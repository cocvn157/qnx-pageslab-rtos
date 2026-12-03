/**
 * QnxPageSlab — Deterministic QNX Neutrino 8.0 Low-Level Memory & SHM Engine
 *
 * Implements:
 * 1. Two-Level Segregated Fit (TLSF 3.1) O(1) real-time heap/slab allocator
 *    with FL/SL bitmaps, boundary-tag coalescing, 64B cache-line alignment,
 *    OOM backpressure, and deterministic WCET step/cycle telemetry.
 * 2. POSIX Shared Memory (shm_open / mmap64 / SHMCTL_ANON / MAP_PHYS) zero-copy
 *    virtual-to-physical page-table mapper with 4KB/64KB/2MB pages, guard-page
 *    traps, contiguous physical DMA boundary checks, 64B false-sharing detector,
 *    and SMP TLB shootdown telemetry.
 */

export const SL_INDEX_COUNT_LOG2 = 4;
export const SL_INDEX_COUNT = 1 << SL_INDEX_COUNT_LOG2; // 16 subdivisions per FL class
export const ALIGN_SIZE_LOG2 = 4;
export const ALIGN_SIZE = 1 << ALIGN_SIZE_LOG2; // 16B minimum alignment
export const FL_INDEX_SHIFT = SL_INDEX_COUNT_LOG2 + ALIGN_SIZE_LOG2; // 8 -> SMALL_BLOCK = 256B
export const SMALL_BLOCK_SIZE = 1 << FL_INDEX_SHIFT; // 256B
export const FL_INDEX_MAX = 22; // up to 4 MiB
export const FL_INDEX_COUNT = FL_INDEX_MAX - FL_INDEX_SHIFT + 1; // 15 FL classes (0..14)
export const CACHE_LINE_BYTES = 64;
export const MIN_BLOCK_SIZE = ALIGN_SIZE; // 16B

export type PageSizeBytes = 4096 | 65536 | 2097152;
export type ShmBackingType = 'SHMCTL_ANON' | 'SHM_PHYS_CONTIG' | 'TYPED_MEM_DMA';
export type CachePolicy = 'WB' | 'WT' | 'NC_DMA';
export type AccessProbeType = 'CPU_READ' | 'CPU_WRITE' | 'DMA_CONTIG' | 'DMA_SG';

export interface TlsfIndex {
  fl: number;
  sl: number;
}

export interface SlabBlock {
  id: number;
  offset: number;
  size: number;
  requestedSize: number;
  alignPad: number;
  isFree: boolean;
  tag: string;
  ownerPid: number;
  coreId: number;
  cacheAligned: boolean;
  fl: number;
  sl: number;
  allocSeq: number;
}

export interface FalseSharingHazard {
  cacheLineIndex: number;
  cacheLineAddressHex: string;
  blockAId: number;
  blockATag: string;
  coreA: number;
  blockBId: number;
  blockBTag: string;
  coreB: number;
}

export interface TlsfAllocResult {
  ok: boolean;
  status: 'OK' | 'OOM_BACKPRESSURE' | 'INVALID_SIZE';
  blockId: number | null;
  offset: number | null;
  size: number;
  fl: number;
  sl: number;
  lookupSteps: number;
  wcetCycles: number;
  didSplit: boolean;
  didAlignSplit: boolean;
}

export interface TlsfFreeResult {
  ok: boolean;
  freedBlockId: number;
  mergedLeft: boolean;
  mergedRight: boolean;
  resultingBlockId: number;
  resultingSize: number;
  fl: number;
  sl: number;
  wcetCycles: number;
}

export interface TlsfSnapshot {
  poolSize: number;
  baseAddress: number;
  flBitmap: number;
  slBitmap: number[];
  freeLists: Record<string, number[]>;
  blocks: SlabBlock[];
  totalAllocatedBytes: number;
  totalFreeBytes: number;
  largestFreeBlockBytes: number;
  externalFragmentationPct: number;
  falseSharingHazards: FalseSharingHazard[];
  allocCount: number;
  freeCount: number;
  splitCount: number;
  coalesceCount: number;
  oomCount: number;
  lastLookupSteps: number;
  maxLookupSteps: number;
  lastWcetCycles: number;
  maxWcetCycles: number;
}

/** Count trailing zeros of a 32-bit positive integer (0..31), -1 if 0 */
export function ctz32(x: number): number {
  const v = x >>> 0;
  if (v === 0) return -1;
  return 31 - Math.clz32(v & -v);
}

/** Floor(log2(x)) for x >= 1 */
export function fls32(x: number): number {
  const v = x >>> 0;
  if (v === 0) return -1;
  return 31 - Math.clz32(v);
}

export function alignUp(value: number, align: number): number {
  return (value + align - 1) & ~(align - 1);
}

export function formatHex(value: number, width = 8): string {
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(width, '0')}`;
}

export function mappingInsert(size: number): TlsfIndex {
  if (size < SMALL_BLOCK_SIZE) {
    return {
      fl: 0,
      sl: Math.max(0, Math.min(SL_INDEX_COUNT - 1, size >>> ALIGN_SIZE_LOG2)),
    };
  }
  const rawFl = fls32(size);
  const sl = (size >>> (rawFl - SL_INDEX_COUNT_LOG2)) ^ (1 << SL_INDEX_COUNT_LOG2);
  const fl = Math.min(FL_INDEX_COUNT - 1, rawFl - FL_INDEX_SHIFT + 1);
  return { fl, sl };
}

export function mappingSearch(size: number): TlsfIndex {
  let adjusted = size;
  if (adjusted >= SMALL_BLOCK_SIZE) {
    const round = (1 << (fls32(adjusted) - SL_INDEX_COUNT_LOG2)) - 1;
    adjusted = adjusted + round;
  } else {
    adjusted = alignUp(adjusted, ALIGN_SIZE);
  }
  return mappingInsert(adjusted);
}

export function binKey(fl: number, sl: number): string {
  return `${fl}:${sl}`;
}

export function getBinRangeBytes(fl: number, sl: number): { min: number; max: number } {
  if (fl === 0) {
    const min = sl * ALIGN_SIZE;
    return { min, max: min + ALIGN_SIZE - 1 };
  }
  const rawFl = fl + FL_INDEX_SHIFT - 1;
  const step = 1 << (rawFl - SL_INDEX_COUNT_LOG2);
  const base = 1 << rawFl;
  const min = base + sl * step;
  return { min, max: min + step - 1 };
}

export class TlsfAllocator {
  public readonly poolSize: number;
  public readonly baseAddress: number;
  private flBitmap = 0;
  private slBitmap: number[] = new Array(FL_INDEX_COUNT).fill(0);
  private freeLists: Map<string, number[]> = new Map();
  private blocks: SlabBlock[] = [];
  private nextBlockId = 1;
  private allocSeq = 0;

  private allocCount = 0;
  private freeCount = 0;
  private splitCount = 0;
  private coalesceCount = 0;
  private oomCount = 0;
  private lastLookupSteps = 0;
  private maxLookupSteps = 0;
  private lastWcetCycles = 0;
  private maxWcetCycles = 0;

  constructor(poolSize = 65536, baseAddress = 0x80400000) {
    const alignedPool = Math.max(MIN_BLOCK_SIZE * 4, alignUp(poolSize, ALIGN_SIZE));
    this.poolSize = alignedPool;
    this.baseAddress = baseAddress >>> 0;

    const initialId = this.nextBlockId++;
    const idx = mappingInsert(alignedPool);
    const rootBlock: SlabBlock = {
      id: initialId,
      offset: 0,
      size: alignedPool,
      requestedSize: 0,
      alignPad: 0,
      isFree: true,
      tag: 'free_pool',
      ownerPid: 0,
      coreId: -1,
      cacheAligned: false,
      fl: idx.fl,
      sl: idx.sl,
      allocSeq: 0,
    };
    this.blocks.push(rootBlock);
    this.insertFreeBlock(rootBlock);
  }

  private insertFreeBlock(block: SlabBlock): void {
    const idx = mappingInsert(block.size);
    block.isFree = true;
    block.fl = idx.fl;
    block.sl = idx.sl;
    block.tag = 'free';
    block.ownerPid = 0;
    block.coreId = -1;
    block.requestedSize = 0;
    block.alignPad = 0;

    const key = binKey(idx.fl, idx.sl);
    let list = this.freeLists.get(key);
    if (!list) {
      list = [];
      this.freeLists.set(key, list);
    }
    list.push(block.id);
    this.slBitmap[idx.fl] |= 1 << idx.sl;
    this.flBitmap |= 1 << idx.fl;
  }

  private removeFreeBlock(block: SlabBlock): void {
    const key = binKey(block.fl, block.sl);
    const list = this.freeLists.get(key);
    if (list) {
      const pos = list.indexOf(block.id);
      if (pos !== -1) {
        list.splice(pos, 1);
      }
      if (list.length === 0) {
        this.freeLists.delete(key);
        this.slBitmap[block.fl] &= ~(1 << block.sl);
        if (this.slBitmap[block.fl] === 0) {
          this.flBitmap &= ~(1 << block.fl);
        }
      }
    }
  }

  private findSuitableBlock(
    targetFl: number,
    targetSl: number,
  ): { block: SlabBlock | null; lookupSteps: number; foundFl: number; foundSl: number } {
    const slMap = this.slBitmap[targetFl] & (~0 << targetSl);
    if (slMap !== 0) {
      const foundSl = ctz32(slMap);
      const list = this.freeLists.get(binKey(targetFl, foundSl));
      const blockId = list && list.length > 0 ? list[0] : undefined;
      const block = blockId !== undefined ? this.blocks.find((b) => b.id === blockId) ?? null : null;
      return { block, lookupSteps: 1, foundFl: targetFl, foundSl };
    }

    const flMap = this.flBitmap & (~0 << (targetFl + 1));
    if (flMap === 0) {
      return { block: null, lookupSteps: 2, foundFl: -1, foundSl: -1 };
    }

    const foundFl = ctz32(flMap);
    const foundSl = ctz32(this.slBitmap[foundFl]);
    const list = this.freeLists.get(binKey(foundFl, foundSl));
    const blockId = list && list.length > 0 ? list[0] : undefined;
    const block = blockId !== undefined ? this.blocks.find((b) => b.id === blockId) ?? null : null;
    return { block, lookupSteps: 3, foundFl, foundSl };
  }

  public alloc(
    requestedSize: number,
    options?: {
      tag?: string;
      ownerPid?: number;
      coreId?: number;
      cacheAligned?: boolean;
    },
  ): TlsfAllocResult {
    if (!Number.isFinite(requestedSize) || requestedSize <= 0) {
      return {
        ok: false,
        status: 'INVALID_SIZE',
        blockId: null,
        offset: null,
        size: 0,
        fl: -1,
        sl: -1,
        lookupSteps: 0,
        wcetCycles: 4,
        didSplit: false,
        didAlignSplit: false,
      };
    }

    const cacheAligned = options?.cacheAligned ?? false;
    const alignRequirement = cacheAligned ? CACHE_LINE_BYTES : ALIGN_SIZE;
    const alignedSize = Math.max(MIN_BLOCK_SIZE, alignUp(Math.ceil(requestedSize), alignRequirement));

    // Worst-case alignment gap when offset is not 64B-aligned is 48B (64 - 16)
    const searchSize = cacheAligned ? alignedSize + (CACHE_LINE_BYTES - ALIGN_SIZE) : alignedSize;
    const searchIdx = mappingSearch(searchSize);
    let { block, lookupSteps } = this.findSuitableBlock(searchIdx.fl, searchIdx.sl);

    // If worst-case padded search failed, try exact alignedSize on blocks that happen to be 64B aligned
    if (!block && cacheAligned) {
      const exactIdx = mappingSearch(alignedSize);
      const fallback = this.findSuitableBlock(exactIdx.fl, exactIdx.sl);
      if (fallback.block && fallback.block.offset % CACHE_LINE_BYTES === 0 && fallback.block.size >= alignedSize) {
        block = fallback.block;
        lookupSteps = fallback.lookupSteps;
      }
    }

    if (!block || block.size < alignedSize) {
      this.oomCount++;
      this.lastLookupSteps = lookupSteps;
      this.maxLookupSteps = Math.max(this.maxLookupSteps, lookupSteps);
      const wcet = 10 + lookupSteps * 4;
      this.lastWcetCycles = wcet;
      this.maxWcetCycles = Math.max(this.maxWcetCycles, wcet);
      return {
        ok: false,
        status: 'OOM_BACKPRESSURE',
        blockId: null,
        offset: null,
        size: alignedSize,
        fl: searchIdx.fl,
        sl: searchIdx.sl,
        lookupSteps,
        wcetCycles: wcet,
        didSplit: false,
        didAlignSplit: false,
      };
    }

    this.removeFreeBlock(block);
    let physIdx = this.blocks.findIndex((b) => b.id === block!.id);
    let didAlignSplit = false;
    let didSplit = false;

    // Handle 64B cache-line alignment prefix split if needed
    if (cacheAligned && block.offset % CACHE_LINE_BYTES !== 0) {
      const prefixPad = CACHE_LINE_BYTES - (block.offset % CACHE_LINE_BYTES);
      if (block.size - prefixPad >= alignedSize) {
        const prefixBlock: SlabBlock = {
          id: this.nextBlockId++,
          offset: block.offset,
          size: prefixPad,
          requestedSize: 0,
          alignPad: 0,
          isFree: true,
          tag: 'free',
          ownerPid: 0,
          coreId: -1,
          cacheAligned: false,
          fl: 0,
          sl: 0,
          allocSeq: 0,
        };
        block.offset += prefixPad;
        block.size -= prefixPad;
        this.blocks.splice(physIdx, 0, prefixBlock);
        physIdx += 1;
        this.insertFreeBlock(prefixBlock);
        this.splitCount++;
        didAlignSplit = true;
      }
    }

    const remainder = block.size - alignedSize;
    if (remainder >= MIN_BLOCK_SIZE) {
      block.size = alignedSize;
      const tailBlock: SlabBlock = {
        id: this.nextBlockId++,
        offset: block.offset + alignedSize,
        size: remainder,
        requestedSize: 0,
        alignPad: 0,
        isFree: true,
        tag: 'free',
        ownerPid: 0,
        coreId: -1,
        cacheAligned: false,
        fl: 0,
        sl: 0,
        allocSeq: 0,
      };
      this.blocks.splice(physIdx + 1, 0, tailBlock);
      this.insertFreeBlock(tailBlock);
      this.splitCount++;
      didSplit = true;
    }

    const finalIdx = mappingInsert(block.size);
    block.isFree = false;
    block.requestedSize = Math.ceil(requestedSize);
    block.alignPad = block.size - block.requestedSize;
    block.tag = options?.tag ?? `slab_${this.allocSeq + 1}`;
    block.ownerPid = options?.ownerPid ?? 1001;
    block.coreId = options?.coreId ?? 0;
    block.cacheAligned = cacheAligned;
    block.fl = finalIdx.fl;
    block.sl = finalIdx.sl;
    block.allocSeq = ++this.allocSeq;

    this.allocCount++;
    this.lastLookupSteps = lookupSteps;
    this.maxLookupSteps = Math.max(this.maxLookupSteps, lookupSteps);

    const wcetCycles = 12 + lookupSteps * 4 + (didSplit ? 5 : 0) + (didAlignSplit ? 4 : 0);
    this.lastWcetCycles = wcetCycles;
    this.maxWcetCycles = Math.max(this.maxWcetCycles, wcetCycles);

    return {
      ok: true,
      status: 'OK',
      blockId: block.id,
      offset: block.offset,
      size: block.size,
      fl: block.fl,
      sl: block.sl,
      lookupSteps,
      wcetCycles,
      didSplit,
      didAlignSplit,
    };
  }

  public free(blockId: number): TlsfFreeResult {
    const idx = this.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1 || this.blocks[idx].isFree) {
      return {
        ok: false,
        freedBlockId: blockId,
        mergedLeft: false,
        mergedRight: false,
        resultingBlockId: blockId,
        resultingSize: 0,
        fl: -1,
        sl: -1,
        wcetCycles: 6,
      };
    }

    let currentIdx = idx;
    let block = this.blocks[currentIdx];
    let mergedLeft = false;
    let mergedRight = false;

    // Coalesce with left physical neighbor if free
    if (currentIdx > 0 && this.blocks[currentIdx - 1].isFree) {
      const left = this.blocks[currentIdx - 1];
      this.removeFreeBlock(left);
      left.size += block.size;
      this.blocks.splice(currentIdx, 1);
      block = left;
      currentIdx -= 1;
      mergedLeft = true;
      this.coalesceCount++;
    }

    // Coalesce with right physical neighbor if free
    if (currentIdx + 1 < this.blocks.length && this.blocks[currentIdx + 1].isFree) {
      const right = this.blocks[currentIdx + 1];
      this.removeFreeBlock(right);
      block.size += right.size;
      this.blocks.splice(currentIdx + 1, 1);
      mergedRight = true;
      this.coalesceCount++;
    }

    this.insertFreeBlock(block);
    this.freeCount++;

    const wcetCycles = 11 + (mergedLeft ? 5 : 0) + (mergedRight ? 5 : 0);
    this.lastWcetCycles = wcetCycles;
    this.maxWcetCycles = Math.max(this.maxWcetCycles, wcetCycles);

    return {
      ok: true,
      freedBlockId: blockId,
      mergedLeft,
      mergedRight,
      resultingBlockId: block.id,
      resultingSize: block.size,
      fl: block.fl,
      sl: block.sl,
      wcetCycles,
    };
  }

  public detectFalseSharing(): FalseSharingHazard[] {
    const hazards: FalseSharingHazard[] = [];
    const seenPairs = new Set<string>();
    const allocated = this.blocks.filter((b) => !b.isFree);

    for (let i = 0; i < allocated.length - 1; i++) {
      const a = allocated[i];
      const b = allocated[i + 1];
      const aEndLine = Math.floor((a.offset + a.size - 1) / CACHE_LINE_BYTES);
      const bStartLine = Math.floor(b.offset / CACHE_LINE_BYTES);
      if (aEndLine === bStartLine && a.coreId !== b.coreId) {
        const pairKey = `${aEndLine}:${a.id}:${b.id}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          hazards.push({
            cacheLineIndex: aEndLine,
            cacheLineAddressHex: formatHex(this.baseAddress + aEndLine * CACHE_LINE_BYTES),
            blockAId: a.id,
            blockATag: a.tag,
            coreA: a.coreId,
            blockBId: b.id,
            blockBTag: b.tag,
            coreB: b.coreId,
          });
        }
      }
    }
    return hazards;
  }

  public getSnapshot(): TlsfSnapshot {
    let totalAllocatedBytes = 0;
    let totalFreeBytes = 0;
    let largestFreeBlockBytes = 0;

    for (const b of this.blocks) {
      if (b.isFree) {
        totalFreeBytes += b.size;
        if (b.size > largestFreeBlockBytes) {
          largestFreeBlockBytes = b.size;
        }
      } else {
        totalAllocatedBytes += b.size;
      }
    }

    const externalFragmentationPct =
      totalFreeBytes > 0
        ? Number((((totalFreeBytes - largestFreeBlockBytes) / totalFreeBytes) * 100).toFixed(2))
        : 0;

    const freeListsObj: Record<string, number[]> = {};
    for (const [k, v] of this.freeLists.entries()) {
      freeListsObj[k] = [...v];
    }

    return {
      poolSize: this.poolSize,
      baseAddress: this.baseAddress,
      flBitmap: this.flBitmap >>> 0,
      slBitmap: [...this.slBitmap],
      freeLists: freeListsObj,
      blocks: this.blocks.map((b) => ({ ...b })),
      totalAllocatedBytes,
      totalFreeBytes,
      largestFreeBlockBytes,
      externalFragmentationPct,
      falseSharingHazards: this.detectFalseSharing(),
      allocCount: this.allocCount,
      freeCount: this.freeCount,
      splitCount: this.splitCount,
      coalesceCount: this.coalesceCount,
      oomCount: this.oomCount,
      lastLookupSteps: this.lastLookupSteps,
      maxLookupSteps: this.maxLookupSteps,
      lastWcetCycles: this.lastWcetCycles,
      maxWcetCycles: this.maxWcetCycles,
    };
  }
}

/* ============================================================================
 * POSIX Shared Memory (shm_open / mmap64 / SHMCTL_ANON / MAP_PHYS) Engine
 * ========================================================================== */

export interface ShmProcessMapping {
  pid: number;
  procName: string;
  coreId: number;
  virtBase: number;
  prot: 'PROT_READ | PROT_WRITE' | 'PROT_READ';
  cachePolicy: CachePolicy;
  tlbShootdowns: number;
}

export interface ShmRegion {
  regionId: string;
  shmName: string;
  backingType: ShmBackingType;
  pageSize: PageSizeBytes;
  sizeBytes: number;
  physContiguous: boolean;
  guardPagesEnabled: boolean;
  physBase: number;
  physFrames: number[]; // PFN array (one per page)
  mappings: ShmProcessMapping[];
  totalShootdownLatencyNs: number;
}

export interface ShmProbeResult {
  status:
    | 'OK_ZERO_COPY'
    | 'DMA_BOUNDARY_FAULT'
    | 'SIGSEGV_GUARD_TRAP'
    | 'SIGSEGV_PROT_FAULT'
    | 'OUT_OF_RANGE_FAULT'
    | 'PID_NOT_MAPPED';
  pid: number;
  virtStart: number;
  virtEnd: number;
  physStart: number | null;
  pageSize: PageSizeBytes;
  startPageIndex: number;
  endPageIndex: number;
  pagesSpanned: number;
  crossesPageBoundary: boolean;
  dmaContiguousOk: boolean;
  pfnSequence: number[];
  zeroCopyPeers: number;
  message: string;
}

export function createShmRegion(params: {
  regionId: string;
  shmName: string;
  backingType: ShmBackingType;
  pageSize: PageSizeBytes;
  pageCount: number;
  physContiguous: boolean;
  guardPagesEnabled: boolean;
  physBase?: number;
  mappings: ShmProcessMapping[];
}): ShmRegion {
  const pageCount = Math.max(1, params.pageCount);
  const physBase = (params.physBase ?? 0x42000000) >>> 0;
  const basePfn = Math.floor(physBase / params.pageSize);
  const physFrames: number[] = [];

  for (let i = 0; i < pageCount; i++) {
    if (params.physContiguous) {
      physFrames.push(basePfn + i);
    } else {
      // Deterministic non-contiguous OS scatter-gather PFNs
      physFrames.push(basePfn + i * 7 + ((i % 3) * 11));
    }
  }

  return {
    regionId: params.regionId,
    shmName: params.shmName,
    backingType: params.backingType,
    pageSize: params.pageSize,
    sizeBytes: pageCount * params.pageSize,
    physContiguous: params.physContiguous,
    guardPagesEnabled: params.guardPagesEnabled,
    physBase,
    physFrames,
    mappings: params.mappings.map((m) => ({ ...m })),
    totalShootdownLatencyNs: 0,
  };
}

export function probeShmAccess(
  region: ShmRegion,
  pid: number,
  offsetBytes: number,
  lengthBytes: number,
  accessType: AccessProbeType,
): ShmProbeResult {
  const mapping = region.mappings.find((m) => m.pid === pid);
  if (!mapping) {
    return {
      status: 'PID_NOT_MAPPED',
      pid,
      virtStart: 0,
      virtEnd: 0,
      physStart: null,
      pageSize: region.pageSize,
      startPageIndex: -1,
      endPageIndex: -1,
      pagesSpanned: 0,
      crossesPageBoundary: false,
      dmaContiguousOk: false,
      pfnSequence: [],
      zeroCopyPeers: 0,
      message: `PID ${pid} has no mmap64 mapping to ${region.shmName}`,
    };
  }

  const len = Math.max(1, Math.floor(lengthBytes));
  const off = Math.max(0, Math.floor(offsetBytes));
  const virtStart = (mapping.virtBase + off) >>> 0;
  const virtEnd = (virtStart + len - 1) >>> 0;
  const zeroCopyPeers = Math.max(0, region.mappings.length - 1);

  if (accessType === 'CPU_WRITE' && mapping.prot === 'PROT_READ') {
    return {
      status: 'SIGSEGV_PROT_FAULT',
      pid,
      virtStart,
      virtEnd,
      physStart: null,
      pageSize: region.pageSize,
      startPageIndex: Math.floor(off / region.pageSize),
      endPageIndex: Math.floor((off + len - 1) / region.pageSize),
      pagesSpanned: 0,
      crossesPageBoundary: false,
      dmaContiguousOk: false,
      pfnSequence: [],
      zeroCopyPeers,
      message: `Write fault at ${formatHex(virtStart)}: mapping is PROT_READ only`,
    };
  }

  if (off + len > region.sizeBytes) {
    if (region.guardPagesEnabled && off + len <= region.sizeBytes + region.pageSize) {
      return {
        status: 'SIGSEGV_GUARD_TRAP',
        pid,
        virtStart,
        virtEnd,
        physStart: null,
        pageSize: region.pageSize,
        startPageIndex: Math.floor(off / region.pageSize),
        endPageIndex: Math.floor((off + len - 1) / region.pageSize),
        pagesSpanned: 0,
        crossesPageBoundary: true,
        dmaContiguousOk: false,
        pfnSequence: [],
        zeroCopyPeers,
        message: `Trailing PROT_NONE guard page trapped overrun at offset +${off + len}B (limit ${region.sizeBytes}B)`,
      };
    }
    return {
      status: 'OUT_OF_RANGE_FAULT',
      pid,
      virtStart,
      virtEnd,
      physStart: null,
      pageSize: region.pageSize,
      startPageIndex: -1,
      endPageIndex: -1,
      pagesSpanned: 0,
      crossesPageBoundary: false,
      dmaContiguousOk: false,
      pfnSequence: [],
      zeroCopyPeers,
      message: `Access [${off}, ${off + len}) exceeds SHM size ${region.sizeBytes}B`,
    };
  }

  const startPageIndex = Math.floor(off / region.pageSize);
  const endPageIndex = Math.floor((off + len - 1) / region.pageSize);
  const pageOffset = off % region.pageSize;
  const pfnSequence = region.physFrames.slice(startPageIndex, endPageIndex + 1);
  const physStart = pfnSequence[0] * region.pageSize + pageOffset;
  const crossesPageBoundary = endPageIndex > startPageIndex;

  let dmaContiguousOk = true;
  for (let i = 1; i < pfnSequence.length; i++) {
    if (pfnSequence[i] !== pfnSequence[i - 1] + 1) {
      dmaContiguousOk = false;
      break;
    }
  }

  if (accessType === 'DMA_CONTIG' && crossesPageBoundary && !dmaContiguousOk) {
    return {
      status: 'DMA_BOUNDARY_FAULT',
      pid,
      virtStart,
      virtEnd,
      physStart,
      pageSize: region.pageSize,
      startPageIndex,
      endPageIndex,
      pagesSpanned: pfnSequence.length,
      crossesPageBoundary,
      dmaContiguousOk: false,
      pfnSequence,
      zeroCopyPeers,
      message: `Single-descriptor DMA crosses non-contiguous PFNs [${pfnSequence.join(' -> ')}]; requires SHM_PHYS_CONTIG (MAP_PHYS) or scatter-gather`,
    };
  }

  return {
    status: 'OK_ZERO_COPY',
    pid,
    virtStart,
    virtEnd,
    physStart,
    pageSize: region.pageSize,
    startPageIndex,
    endPageIndex,
    pagesSpanned: pfnSequence.length,
    crossesPageBoundary,
    dmaContiguousOk,
    pfnSequence,
    zeroCopyPeers,
    message: `Zero-copy physical translation verified (${pfnSequence.length} page${pfnSequence.length > 1 ? 's' : ''}, ${zeroCopyPeers} peer mapping${zeroCopyPeers !== 1 ? 's' : ''})`,
  };
}

export function triggerTlbShootdown(
  region: ShmRegion,
  initiatorPid: number,
  targetPid: number,
  newProt: 'PROT_READ | PROT_WRITE' | 'PROT_READ',
): { region: ShmRegion; remoteCoresInvalidated: number; shootdownLatencyNs: number } {
  const updatedMappings = region.mappings.map((m) => ({ ...m }));
  const target = updatedMappings.find((m) => m.pid === targetPid);
  const initiator = updatedMappings.find((m) => m.pid === initiatorPid);
  if (!target) {
    return { region, remoteCoresInvalidated: 0, shootdownLatencyNs: 0 };
  }
  target.prot = newProt;

  const remoteCores = new Set<number>();
  for (const m of updatedMappings) {
    if (!initiator || m.coreId !== initiator.coreId) {
      m.tlbShootdowns += 1;
      remoteCores.add(m.coreId);
    }
  }

  const remoteCoresInvalidated = remoteCores.size;
  const shootdownLatencyNs = remoteCoresInvalidated * 420;
  return {
    region: {
      ...region,
      mappings: updatedMappings,
      totalShootdownLatencyNs: region.totalShootdownLatencyNs + shootdownLatencyNs,
    },
    remoteCoresInvalidated,
    shootdownLatencyNs,
  };
}

/* ============================================================================
 * Deterministic RTOS Stress & Latency Histogram Harness
 * ========================================================================== */

export function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StressBenchmarkConfig {
  seed: number;
  poolSize: number;
  operations: number;
  cacheAligned: boolean;
  maxAllocSize: number;
}

export interface LatencyHistogramBucket {
  label: string;
  minNs: number;
  maxNs: number;
  count: number;
}

export interface StressBenchmarkReport {
  seed: number;
  poolSize: number;
  operations: number;
  cacheAligned: boolean;
  allocSuccessCount: number;
  oomBackpressureCount: number;
  freeCount: number;
  coalesceCount: number;
  maxLookupSteps: number;
  p50Ns: number;
  p99Ns: number;
  wcetNs: number;
  peakUsedBytes: number;
  finalFragmentationPct: number;
  falseSharingHazardCount: number;
  histogram: LatencyHistogramBucket[];
}

export function runStressBenchmark(config: StressBenchmarkConfig): StressBenchmarkReport {
  const rng = mulberry32(config.seed);
  const alloc = new TlsfAllocator(config.poolSize);
  const liveBlocks: number[] = [];
  const latenciesNs: number[] = [];

  let allocSuccessCount = 0;
  let oomBackpressureCount = 0;
  let freeCount = 0;
  let peakUsedBytes = 0;

  const sizes = [24, 48, 64, 96, 128, 256, 384, 512, 1024, 2048, 4096];

  for (let i = 0; i < config.operations; i++) {
    const doFree = liveBlocks.length > 0 && (rng() < 0.46 || liveBlocks.length > 48);
    if (doFree) {
      const pick = Math.floor(rng() * liveBlocks.length);
      const id = liveBlocks.splice(pick, 1)[0];
      const res = alloc.free(id);
      if (res.ok) {
        freeCount++;
        // Model 2.0 GHz ARM64 QNX Neutrino cycle -> ns (0.5 ns/cycle)
        latenciesNs.push(Number((res.wcetCycles * 0.5).toFixed(1)));
      }
    } else {
      const rawSize = sizes[Math.floor(rng() * sizes.length)];
      const reqSize = Math.min(config.maxAllocSize, rawSize);
      const coreId = i % 4;
      const res = alloc.alloc(reqSize, {
        tag: `rt_task_${i}`,
        ownerPid: 2100 + (i % 3),
        coreId,
        cacheAligned: config.cacheAligned,
      });
      latenciesNs.push(Number((res.wcetCycles * 0.5).toFixed(1)));
      if (res.ok && res.blockId !== null) {
        allocSuccessCount++;
        liveBlocks.push(res.blockId);
      } else if (res.status === 'OOM_BACKPRESSURE') {
        oomBackpressureCount++;
      }
    }

    const snap = alloc.getSnapshot();
    if (snap.totalAllocatedBytes > peakUsedBytes) {
      peakUsedBytes = snap.totalAllocatedBytes;
    }
  }

  const finalSnap = alloc.getSnapshot();
  const sorted = [...latenciesNs].sort((a, b) => a - b);
  const p50Ns = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.5)] : 0;
  const p99Ns = sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] : 0;
  const wcetNs = sorted.length > 0 ? sorted[sorted.length - 1] : 0;

  const buckets: LatencyHistogramBucket[] = [
    { label: '0–8 ns', minNs: 0, maxNs: 8, count: 0 },
    { label: '8–11 ns', minNs: 8, maxNs: 11, count: 0 },
    { label: '11–13 ns', minNs: 11, maxNs: 13, count: 0 },
    { label: '13–16 ns', minNs: 13, maxNs: 16, count: 0 },
    { label: '16+ ns', minNs: 16, maxNs: 999, count: 0 },
  ];

  for (const lat of sorted) {
    const bucket = buckets.find((b) => lat >= b.minNs && lat < b.maxNs) ?? buckets[buckets.length - 1];
    bucket.count++;
  }

  return {
    seed: config.seed,
    poolSize: config.poolSize,
    operations: config.operations,
    cacheAligned: config.cacheAligned,
    allocSuccessCount,
    oomBackpressureCount,
    freeCount,
    coalesceCount: finalSnap.coalesceCount,
    maxLookupSteps: finalSnap.maxLookupSteps,
    p50Ns,
    p99Ns,
    wcetNs,
    peakUsedBytes,
    finalFragmentationPct: finalSnap.externalFragmentationPct,
    falseSharingHazardCount: finalSnap.falseSharingHazards.length,
    histogram: buckets,
  };
}
