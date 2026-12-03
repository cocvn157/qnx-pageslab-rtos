import { describe, expect, it } from 'vitest';
import {
  ALIGN_SIZE,
  CACHE_LINE_BYTES,
  FL_INDEX_COUNT,
  SL_INDEX_COUNT,
  SMALL_BLOCK_SIZE,
  TlsfAllocator,
  alignUp,
  createShmRegion,
  ctz32,
  fls32,
  formatHex,
  getBinRangeBytes,
  mappingInsert,
  mappingSearch,
  probeShmAccess,
  runStressBenchmark,
  triggerTlbShootdown,
} from '@shared/pageSlabEngine';
import {
  RTOS_MEMORY_SCENARIOS,
  exportTelemetryJson,
  getScenarioById,
} from '@shared/scenarios';

function assertNoAdjacentFreeBlocks(alloc: TlsfAllocator): void {
  const blocks = alloc.getSnapshot().blocks;
  for (let i = 0; i < blocks.length - 1; i++) {
    expect(blocks[i].isFree && blocks[i + 1].isFree).toBe(false);
    expect(blocks[i].offset + blocks[i].size).toBe(blocks[i + 1].offset);
  }
  const last = blocks[blocks.length - 1];
  expect(last.offset + last.size).toBe(alloc.poolSize);
}

describe('Bitmask & Alignment Primitives', () => {
  it('computes ctz32 accurately across bit positions', () => {
    expect(ctz32(0)).toBe(-1);
    expect(ctz32(1)).toBe(0);
    expect(ctz32(2)).toBe(1);
    expect(ctz32(0x80000000)).toBe(31);
    expect(ctz32(0x00101000)).toBe(12);
  });

  it('computes fls32 (floor log2) accurately', () => {
    expect(fls32(0)).toBe(-1);
    expect(fls32(1)).toBe(0);
    expect(fls32(16)).toBe(4);
    expect(fls32(255)).toBe(7);
    expect(fls32(256)).toBe(8);
    expect(fls32(65536)).toBe(16);
  });

  it('alignUp rounds cleanly to power-of-two boundaries', () => {
    expect(alignUp(1, 16)).toBe(16);
    expect(alignUp(16, 16)).toBe(16);
    expect(alignUp(17, 16)).toBe(32);
    expect(alignUp(65, 64)).toBe(128);
  });

  it('formatHex pads 32-bit addresses deterministically', () => {
    expect(formatHex(0)).toBe('0x00000000');
    expect(formatHex(0x80400000)).toBe('0x80400000');
    expect(formatHex(0x1a4)).toBe('0x000001A4');
  });
});

describe('TLSF Mapping Math (mappingInsert & mappingSearch)', () => {
  it('maps small blocks (<256B) into fl=0 with 16B steps', () => {
    expect(mappingInsert(16)).toEqual({ fl: 0, sl: 1 });
    expect(mappingInsert(32)).toEqual({ fl: 0, sl: 2 });
    expect(mappingInsert(240)).toEqual({ fl: 0, sl: 15 });
  });

  it('maps boundary 256B and 512B into fl=1 and fl=2 sl=0', () => {
    expect(mappingInsert(256)).toEqual({ fl: 1, sl: 0 });
    expect(mappingInsert(511)).toEqual({ fl: 1, sl: 15 });
    expect(mappingInsert(512)).toEqual({ fl: 2, sl: 0 });
  });

  it('mappingSearch guarantees bin minimum >= requested size', () => {
    const testSizes = [16, 17, 64, 129, 255, 256, 257, 300, 511, 512, 513, 1025, 4097, 12345];
    for (const s of testSizes) {
      const idx = mappingSearch(s);
      const range = getBinRangeBytes(idx.fl, idx.sl);
      expect(range.min).toBeGreaterThanOrEqual(alignUp(s, ALIGN_SIZE));
    }
  });

  it('bin ranges cover contiguous non-overlapping intervals', () => {
    for (let fl = 0; fl < 6; fl++) {
      for (let sl = 0; sl < SL_INDEX_COUNT; sl++) {
        const cur = getBinRangeBytes(fl, sl);
        expect(cur.max).toBeGreaterThanOrEqual(cur.min);
        if (sl < SL_INDEX_COUNT - 1) {
          const next = getBinRangeBytes(fl, sl + 1);
          expect(cur.max + 1).toBe(next.min);
        }
      }
    }
  });

  it('keeps FL_INDEX_COUNT and SMALL_BLOCK_SIZE consistent', () => {
    expect(SMALL_BLOCK_SIZE).toBe(256);
    expect(FL_INDEX_COUNT).toBe(15);
  });
});

describe('TlsfAllocator Core Operations & Invariants', () => {
  it('initializes with a single free pool block matching poolSize', () => {
    const alloc = new TlsfAllocator(16384, 0x80400000);
    const snap = alloc.getSnapshot();
    expect(snap.poolSize).toBe(16384);
    expect(snap.totalFreeBytes).toBe(16384);
    expect(snap.totalAllocatedBytes).toBe(0);
    expect(snap.blocks.length).toBe(1);
    expect(snap.flBitmap).not.toBe(0);
    expect(snap.externalFragmentationPct).toBe(0);
  });

  it('rejects zero, negative, or non-finite allocation sizes', () => {
    const alloc = new TlsfAllocator(4096);
    expect(alloc.alloc(0).status).toBe('INVALID_SIZE');
    expect(alloc.alloc(-64).status).toBe('INVALID_SIZE');
    expect(alloc.alloc(Number.NaN).status).toBe('INVALID_SIZE');
  });

  it('splits blocks accurately and aligns small requests to 16B', () => {
    const alloc = new TlsfAllocator(4096);
    const r1 = alloc.alloc(17, { tag: 'tiny_msg' });
    expect(r1.ok).toBe(true);
    expect(r1.size).toBe(32);
    expect(r1.offset).toBe(0);
    expect(r1.didSplit).toBe(true);
    const snap = alloc.getSnapshot();
    expect(snap.totalAllocatedBytes).toBe(32);
    expect(snap.totalFreeBytes).toBe(4064);
    assertNoAdjacentFreeBlocks(alloc);
  });

  it('coalesces left physical neighbor when freed', () => {
    const alloc = new TlsfAllocator(4096);
    const a = alloc.alloc(256);
    const b = alloc.alloc(256);
    const c = alloc.alloc(256);
    expect(a.ok && b.ok && c.ok).toBe(true);
    alloc.free(a.blockId!);
    const freeB = alloc.free(b.blockId!);
    expect(freeB.mergedLeft).toBe(true);
    expect(freeB.mergedRight).toBe(false);
    expect(freeB.resultingSize).toBe(512);
    assertNoAdjacentFreeBlocks(alloc);
  });

  it('coalesces right physical neighbor when freed', () => {
    const alloc = new TlsfAllocator(4096);
    const a = alloc.alloc(256);
    const b = alloc.alloc(256);
    expect(a.ok && b.ok).toBe(true);
    // b is adjacent to the trailing free pool block
    const freeB = alloc.free(b.blockId!);
    expect(freeB.mergedLeft).toBe(false);
    expect(freeB.mergedRight).toBe(true);
    expect(freeB.resultingSize).toBe(4096 - 256);
    assertNoAdjacentFreeBlocks(alloc);
  });

  it('performs bidirectional 3-way coalesce and recovers 0% fragmentation', () => {
    const alloc = new TlsfAllocator(4096);
    const b1 = alloc.alloc(512);
    const b2 = alloc.alloc(512);
    const b3 = alloc.alloc(512);
    const b4 = alloc.alloc(512);
    alloc.free(b1.blockId!);
    alloc.free(b3.blockId!);
    const mid = alloc.free(b2.blockId!);
    expect(mid.mergedLeft).toBe(true);
    expect(mid.mergedRight).toBe(true);
    expect(mid.resultingSize).toBe(1536);

    alloc.free(b4.blockId!);
    const snap = alloc.getSnapshot();
    expect(snap.blocks.length).toBe(1);
    expect(snap.totalFreeBytes).toBe(4096);
    expect(snap.externalFragmentationPct).toBe(0);
  });

  it('ignores double-free or unknown block ID safely', () => {
    const alloc = new TlsfAllocator(4096);
    const a = alloc.alloc(128);
    expect(alloc.free(a.blockId!).ok).toBe(true);
    expect(alloc.free(a.blockId!).ok).toBe(false);
    expect(alloc.free(99999).ok).toBe(false);
  });

  it('enforces 64B cache-line alignment even after unaligned 16B allocation', () => {
    const alloc = new TlsfAllocator(4096, 0x80400000);
    const small = alloc.alloc(16, { tag: 'unaligned_16', coreId: 0, cacheAligned: false });
    expect(small.offset).toBe(0);
    expect(small.size).toBe(16);

    const aligned = alloc.alloc(128, { tag: 'aligned_64', coreId: 1, cacheAligned: true });
    expect(aligned.ok).toBe(true);
    expect(aligned.offset! % CACHE_LINE_BYTES).toBe(0);
    expect(aligned.offset).toBe(64);
    expect(aligned.didAlignSplit).toBe(true);
    expect(alloc.detectFalseSharing().length).toBe(0);
    assertNoAdjacentFreeBlocks(alloc);
  });

  it('detects 64B cache-line false-sharing across different CPU cores', () => {
    const alloc = new TlsfAllocator(4096, 0x80400000);
    alloc.alloc(16, { tag: 'c0_counter', coreId: 0, cacheAligned: false });
    alloc.alloc(16, { tag: 'c1_counter', coreId: 1, cacheAligned: false });
    const hazards = alloc.detectFalseSharing();
    expect(hazards.length).toBe(1);
    expect(hazards[0].coreA).toBe(0);
    expect(hazards[0].coreB).toBe(1);
    expect(hazards[0].cacheLineAddressHex).toBe('0x80400000');
  });

  it('does not flag false-sharing when adjacent blocks belong to the same CPU core', () => {
    const alloc = new TlsfAllocator(4096);
    alloc.alloc(16, { tag: 'c0_a', coreId: 0, cacheAligned: false });
    alloc.alloc(16, { tag: 'c0_b', coreId: 0, cacheAligned: false });
    expect(alloc.detectFalseSharing().length).toBe(0);
  });

  it('returns OOM_BACKPRESSURE when request exceeds largest contiguous free block', () => {
    const alloc = new TlsfAllocator(2048);
    const a = alloc.alloc(768);
    const b = alloc.alloc(512);
    const c = alloc.alloc(768);
    expect(a.ok && b.ok && c.ok).toBe(true);
    alloc.free(a.blockId!);
    alloc.free(c.blockId!);

    const oom = alloc.alloc(1024);
    expect(oom.ok).toBe(false);
    expect(oom.status).toBe('OOM_BACKPRESSURE');
    expect(alloc.getSnapshot().oomCount).toBe(1);

    // Free middle block -> coalesces to full 2048B -> 1024B succeeds
    alloc.free(b.blockId!);
    const okAfterCoalesce = alloc.alloc(1024);
    expect(okAfterCoalesce.ok).toBe(true);
  });

  it('maintains O(1) lookupSteps <= 3 across fragmented multi-bin heap', () => {
    const alloc = new TlsfAllocator(32768);
    const ids: number[] = [];
    for (let i = 0; i < 40; i++) {
      const r = alloc.alloc(64 + (i % 7) * 96);
      if (r.ok && r.blockId !== null) ids.push(r.blockId);
    }
    for (let i = 0; i < ids.length; i += 2) {
      alloc.free(ids[i]);
    }
    for (const sz of [32, 128, 300, 700, 1500]) {
      const r = alloc.alloc(sz);
      expect(r.lookupSteps).toBeGreaterThanOrEqual(1);
      expect(r.lookupSteps).toBeLessThanOrEqual(3);
    }
    expect(alloc.getSnapshot().maxLookupSteps).toBeLessThanOrEqual(3);
  });
});

describe('POSIX SHM Zero-Copy Page Table, DMA & Guard Page Verification', () => {
  const buildTestShm = (physContiguous: boolean, guardPagesEnabled = true) =>
    createShmRegion({
      regionId: 'shm_test',
      shmName: '/qnx_test_ring',
      backingType: physContiguous ? 'SHM_PHYS_CONTIG' : 'TYPED_MEM_DMA',
      pageSize: 4096,
      pageCount: 4,
      physContiguous,
      guardPagesEnabled,
      physBase: 0x40000000,
      mappings: [
        {
          pid: 100,
          procName: 'driver-tx',
          coreId: 0,
          virtBase: 0x70000000,
          prot: 'PROT_READ | PROT_WRITE',
          cachePolicy: 'NC_DMA',
          tlbShootdowns: 0,
        },
        {
          pid: 200,
          procName: 'consumer-rx',
          coreId: 2,
          virtBase: 0x80000000,
          prot: 'PROT_READ',
          cachePolicy: 'WB',
          tlbShootdowns: 0,
        },
      ],
    });

  it('translates distinct virtual addresses from two PIDs to identical physical address', () => {
    const shm = buildTestShm(true);
    const p1 = probeShmAccess(shm, 100, 512, 256, 'CPU_WRITE');
    const p2 = probeShmAccess(shm, 200, 512, 256, 'CPU_READ');
    expect(p1.status).toBe('OK_ZERO_COPY');
    expect(p2.status).toBe('OK_ZERO_COPY');
    expect(p1.virtStart).toBe(0x70000200);
    expect(p2.virtStart).toBe(0x80000200);
    expect(p1.physStart).toBe(p2.physStart);
    expect(p1.zeroCopyPeers).toBe(1);
  });

  it('rejects CPU_WRITE on PROT_READ mapping with SIGSEGV_PROT_FAULT', () => {
    const shm = buildTestShm(true);
    const res = probeShmAccess(shm, 200, 0, 64, 'CPU_WRITE');
    expect(res.status).toBe('SIGSEGV_PROT_FAULT');
  });

  it('catches buffer overrun into trailing PROT_NONE guard page', () => {
    const shm = buildTestShm(true, true);
    const res = probeShmAccess(shm, 100, 16384 - 64, 128, 'CPU_WRITE');
    expect(res.status).toBe('SIGSEGV_GUARD_TRAP');
  });

  it('flags OUT_OF_RANGE_FAULT when guard pages disabled or overrun exceeds guard page', () => {
    const shm = buildTestShm(true, false);
    const res = probeShmAccess(shm, 100, 16384, 64, 'CPU_READ');
    expect(res.status).toBe('OUT_OF_RANGE_FAULT');
  });

  it('detects DMA_BOUNDARY_FAULT when single-descriptor DMA crosses non-contiguous 4KB PFNs', () => {
    const shm = buildTestShm(false);
    const res = probeShmAccess(shm, 100, 4000, 256, 'DMA_CONTIG');
    expect(res.status).toBe('DMA_BOUNDARY_FAULT');
    expect(res.crossesPageBoundary).toBe(true);
    expect(res.dmaContiguousOk).toBe(false);
    expect(res.pfnSequence.length).toBe(2);
  });

  it('allows scatter-gather DMA_SG across non-contiguous PFNs', () => {
    const shm = buildTestShm(false);
    const res = probeShmAccess(shm, 100, 4000, 256, 'DMA_SG');
    expect(res.status).toBe('OK_ZERO_COPY');
    expect(res.pagesSpanned).toBe(2);
  });

  it('allows DMA_CONTIG across page boundaries when SHM_PHYS_CONTIG is active', () => {
    const shm = buildTestShm(true);
    const res = probeShmAccess(shm, 100, 4000, 256, 'DMA_CONTIG');
    expect(res.status).toBe('OK_ZERO_COPY');
    expect(res.dmaContiguousOk).toBe(true);
    expect(res.pfnSequence[1]).toBe(res.pfnSequence[0] + 1);
  });

  it('returns PID_NOT_MAPPED for unknown process', () => {
    const shm = buildTestShm(true);
    expect(probeShmAccess(shm, 9999, 0, 64, 'CPU_READ').status).toBe('PID_NOT_MAPPED');
  });

  it('records SMP TLB shootdowns across remote cores when changing page protection', () => {
    const shm = buildTestShm(true);
    const updated = triggerTlbShootdown(shm, 100, 200, 'PROT_READ | PROT_WRITE');
    expect(updated.remoteCoresInvalidated).toBe(1);
    expect(updated.shootdownLatencyNs).toBe(420);
    expect(updated.region.totalShootdownLatencyNs).toBe(420);
    // Now PID 200 can write
    const writeAfter = probeShmAccess(updated.region, 200, 0, 64, 'CPU_WRITE');
    expect(writeAfter.status).toBe('OK_ZERO_COPY');
  });
});

describe('Deterministic Stress Harness & Scenarios', () => {
  it('produces identical deterministic benchmark results for identical seed', () => {
    const r1 = runStressBenchmark({
      seed: 1337,
      poolSize: 65536,
      operations: 600,
      cacheAligned: true,
      maxAllocSize: 2048,
    });
    const r2 = runStressBenchmark({
      seed: 1337,
      poolSize: 65536,
      operations: 600,
      cacheAligned: true,
      maxAllocSize: 2048,
    });
    expect(r1).toEqual(r2);
    expect(r1.maxLookupSteps).toBeLessThanOrEqual(3);
    expect(r1.falseSharingHazardCount).toBe(0);
    expect(r1.wcetNs).toBeLessThanOrEqual(20);
  });

  it('detects false-sharing hazards under unaligned stress churn', () => {
    const unaligned = runStressBenchmark({
      seed: 4242,
      poolSize: 32768,
      operations: 500,
      cacheAligned: false,
      maxAllocSize: 512,
    });
    const aligned = runStressBenchmark({
      seed: 4242,
      poolSize: 32768,
      operations: 500,
      cacheAligned: true,
      maxAllocSize: 512,
    });
    expect(unaligned.falseSharingHazardCount).toBeGreaterThan(0);
    expect(aligned.falseSharingHazardCount).toBe(0);
  });

  it('all 4 prebuilt RTOS memory scenarios instantiate cleanly and match invariants', () => {
    expect(RTOS_MEMORY_SCENARIOS.length).toBe(4);
    for (const sc of RTOS_MEMORY_SCENARIOS) {
      const alloc = sc.createAllocator();
      const shm = sc.createShm();
      const snap = alloc.getSnapshot();
      expect(snap.poolSize).toBe(sc.poolSize);
      expect(snap.totalAllocatedBytes + snap.totalFreeBytes).toBe(sc.poolSize);
      expect(snap.maxLookupSteps).toBeLessThanOrEqual(3);
      expect(shm.physFrames.length).toBe(sc.shmConfig.pageCount);
      assertNoAdjacentFreeBlocks(alloc);
    }
  });

  it('smp-false-sharing-storm scenario demonstrates active 64B false-sharing detection', () => {
    const sc = getScenarioById('smp-false-sharing-storm');
    const snap = sc.createAllocator().getSnapshot();
    expect(snap.falseSharingHazards.length).toBeGreaterThan(0);
  });

  it('oom-slab-backpressure scenario records OOM backpressure event', () => {
    const sc = getScenarioById('oom-slab-backpressure');
    const snap = sc.createAllocator().getSnapshot();
    expect(snap.oomCount).toBeGreaterThanOrEqual(1);
    expect(snap.externalFragmentationPct).toBeGreaterThan(0);
  });

  it('exportTelemetryJson outputs valid structured telemetry without secret tokens', () => {
    const sc = getScenarioById('lidar-zerocopy-ring');
    const json = exportTelemetryJson(sc.id, sc.createAllocator().getSnapshot(), sc.createShm());
    const parsed = JSON.parse(json);
    expect(parsed.schema).toBe('qnx-pageslab.telemetry.v1');
    expect(parsed.targetOs).toBe('QNX Neutrino RTOS 8.0');
    expect(parsed.tlsfSummary.maxLookupSteps).toBeLessThanOrEqual(3);
    expect(parsed.shmSummary.shmName).toBe('/qnx_lidar_ring');
  });
});

describe('Additional Edge-Case & Huge-Page Invariants', () => {
  it('supports 64KB and 2MB huge-page SHM geometry translations accurately', () => {
    const shm64k = createShmRegion({
      regionId: 'shm_64k',
      shmName: '/qnx_64k',
      backingType: 'SHMCTL_ANON',
      pageSize: 65536,
      pageCount: 4,
      physContiguous: true,
      guardPagesEnabled: true,
      physBase: 0x44000000,
      mappings: [
        { pid: 10, procName: 'p0', coreId: 0, virtBase: 0x70000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
      ],
    });
    const probe64 = probeShmAccess(shm64k, 10, 65500, 128, 'DMA_CONTIG');
    expect(probe64.status).toBe('OK_ZERO_COPY');
    expect(probe64.pagesSpanned).toBe(2);

    const shm2m = createShmRegion({
      regionId: 'shm_2m',
      shmName: '/qnx_2m',
      backingType: 'SHM_PHYS_CONTIG',
      pageSize: 2097152,
      pageCount: 2,
      physContiguous: true,
      guardPagesEnabled: true,
      physBase: 0x60000000,
      mappings: [
        { pid: 11, procName: 'p1', coreId: 1, virtBase: 0x80000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'NC_DMA', tlbShootdowns: 0 },
      ],
    });
    const probe2m = probeShmAccess(shm2m, 11, 1024, 4096, 'DMA_CONTIG');
    expect(probe2m.status).toBe('OK_ZERO_COPY');
    expect(probe2m.pagesSpanned).toBe(1);
    expect(probe2m.physStart).toBe(0x60000400);
  });

  it('keeps zero-core remote shootdown count when initiator and target share coreId', () => {
    const shm = createShmRegion({
      regionId: 'shm_same_core',
      shmName: '/qnx_same_core',
      backingType: 'SHMCTL_ANON',
      pageSize: 4096,
      pageCount: 2,
      physContiguous: true,
      guardPagesEnabled: true,
      mappings: [
        { pid: 1, procName: 'a', coreId: 0, virtBase: 0x10000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
        { pid: 2, procName: 'b', coreId: 0, virtBase: 0x20000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
      ],
    });
    const res = triggerTlbShootdown(shm, 1, 2, 'PROT_READ');
    expect(res.remoteCoresInvalidated).toBe(0);
    expect(res.shootdownLatencyNs).toBe(0);
  });

  it('handles triggerTlbShootdown gracefully for unknown target PID', () => {
    const shm = getScenarioById('lidar-zerocopy-ring').createShm();
    const res = triggerTlbShootdown(shm, 1012, 999999, 'PROT_READ');
    expect(res.remoteCoresInvalidated).toBe(0);
    expect(res.shootdownLatencyNs).toBe(0);
  });

  it('verifies mappingInsert monotonically increases bin order across sizes', () => {
    const sizes = [16, 32, 64, 128, 240, 256, 320, 512, 1024, 2048, 4096, 8192, 16384, 32768];
    let prevScore = -1;
    for (const sz of sizes) {
      const { fl, sl } = mappingInsert(sz);
      const score = fl * SL_INDEX_COUNT + sl;
      expect(score).toBeGreaterThan(prevScore);
      prevScore = score;
    }
  });

  it('preserves physical block contiguity invariant across 150 random alloc/free steps', () => {
    const alloc = new TlsfAllocator(16384);
    const live: number[] = [];
    for (let i = 0; i < 150; i++) {
      if (live.length > 0 && i % 3 === 0) {
        const id = live.shift()!;
        alloc.free(id);
      } else {
        const r = alloc.alloc(32 + ((i * 73) % 1024), { coreId: i % 4, cacheAligned: i % 2 === 0 });
        if (r.ok && r.blockId !== null) live.push(r.blockId);
      }
      assertNoAdjacentFreeBlocks(alloc);
    }
  });

  it('recovers full pool block after freeing every allocated block in reverse order', () => {
    const alloc = new TlsfAllocator(8192);
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = alloc.alloc(256);
      expect(r.ok).toBe(true);
      ids.push(r.blockId!);
    }
    while (ids.length > 0) {
      alloc.free(ids.pop()!);
    }
    const snap = alloc.getSnapshot();
    expect(snap.blocks.length).toBe(1);
    expect(snap.totalFreeBytes).toBe(8192);
    expect(snap.externalFragmentationPct).toBe(0);
  });

  it('handles single-byte allocation by rounding up to MIN_BLOCK_SIZE (16B)', () => {
    const alloc = new TlsfAllocator(4096);
    const r = alloc.alloc(1);
    expect(r.ok).toBe(true);
    expect(r.size).toBe(16);
  });

  it('handles exact poolSize allocation without creating zero-size tail block', () => {
    const alloc = new TlsfAllocator(4096);
    const r = alloc.alloc(4096);
    expect(r.ok).toBe(true);
    expect(r.didSplit).toBe(false);
    expect(alloc.getSnapshot().blocks.length).toBe(1);
    expect(alloc.getSnapshot().totalFreeBytes).toBe(0);
  });

  it('counts splitCount and coalesceCount accurately during split-and-merge cycle', () => {
    const alloc = new TlsfAllocator(4096);
    const a = alloc.alloc(512);
    const b = alloc.alloc(512);
    expect(alloc.getSnapshot().splitCount).toBe(2);
    alloc.free(a.blockId!);
    alloc.free(b.blockId!);
    expect(alloc.getSnapshot().coalesceCount).toBe(2);
  });

  it('detects guard page trap at exact 1-byte overrun past SHM limit', () => {
    const shm = getScenarioById('lidar-zerocopy-ring').createShm();
    const res = probeShmAccess(shm, 1012, shm.sizeBytes, 1, 'CPU_WRITE');
    expect(res.status).toBe('SIGSEGV_GUARD_TRAP');
  });

  it('verifies benchmark histogram sums cleanly to total executed operations', () => {
    const rep = runStressBenchmark({
      seed: 999,
      poolSize: 32768,
      operations: 300,
      cacheAligned: true,
      maxAllocSize: 1024,
    });
    const histSum = rep.histogram.reduce((acc, b) => acc + b.count, 0);
    expect(histSum).toBe(rep.allocSuccessCount + rep.oomBackpressureCount + rep.freeCount);
    expect(histSum).toBe(300);
  });
});
