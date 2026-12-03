import { useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Play,
  Terminal,
} from 'lucide-react';
import {
  TlsfAllocator,
  createShmRegion,
  formatHex,
  getBinRangeBytes,
  mappingSearch,
  probeShmAccess,
  triggerTlbShootdown,
} from '@shared/pageSlabEngine';

interface CodelabStep {
  id: number;
  title: string;
  duration: string;
  concept: string;
  explanation: string;
  qnxCode: string;
  verifyLabel: string;
  runCheck: (inputVal: number) => { passed: boolean; output: string };
  hasSizeInput?: boolean;
}

const CODELAB_STEPS: CodelabStep[] = [
  {
    id: 1,
    title: 'O(1) TLSF two-level bitscan',
    duration: '3 min',
    concept: 'Hardware CLZ/CTZ segregated bin lookup',
    explanation:
      'Standard general-purpose allocators walk free lists whose length grows with fragmentation. TLSF maps every allocation size into a First-Level power-of-two class (FL) and a 16-way Second-Level linear subdivision (SL). One __builtin_clz and at most two __builtin_ctz instructions locate a guaranteed-fit block in <= 3 constant steps.',
    qnxCode: `static inline void mapping_search(size_t size, uint32_t *out_fl, uint32_t *out_sl) {
    if (size >= SMALL_BLOCK_SIZE) {
        uint32_t raw_fl = 31U - (uint32_t)__builtin_clz((uint32_t)size);
        size += ((size_t)1U << (raw_fl - SL_INDEX_COUNT_LOG2)) - 1U;
    } else {
        size = (size + ALIGN_SIZE - 1U) & ~(ALIGN_SIZE - 1U);
    }
    mapping_insert(size, out_fl, out_sl);
}`,
    verifyLabel: 'Verify FL/SL bin mapping',
    hasSizeInput: true,
    runCheck: (sizeBytes: number) => {
      const safe = Math.max(16, Math.min(65536, Math.floor(sizeBytes || 300)));
      const idx = mappingSearch(safe);
      const range = getBinRangeBytes(idx.fl, idx.sl);
      const ok = range.min >= safe;
      return {
        passed: ok,
        output: `mappingSearch(${safe} B) -> FL=${idx.fl}, SL=${idx.sl} | bin range [${range.min}..${range.max}] B | lookupSteps <= 3`,
      };
    },
  },
  {
    id: 2,
    title: 'Boundary-tag split and coalesce',
    duration: '4 min',
    concept: 'Zero-fragmentation neighbor merge on free()',
    explanation:
      'Every physical slab block stores a prev_phys_block pointer and size flags in its header. On free(), TLSF checks both immediate physical neighbors in O(1) time, unlinks any free neighbor from its (FL, SL) bitmap, and merges them back into one larger bin so two adjacent free blocks never exist.',
    qnxCode: `if (block->prev_phys_block && block_is_free(block->prev_phys_block)) {
    remove_free_block(pool, block->prev_phys_block);
    block_set_size(prev, block_get_size(prev) + HDR + block_get_size(block));
    block = prev;
    pool->coalesce_count++;
}`,
    verifyLabel: 'Run 3-way coalesce trace',
    runCheck: () => {
      const alloc = new TlsfAllocator(4096, 0x80400000);
      const a = alloc.alloc(512, { tag: 'blk_a' });
      const b = alloc.alloc(512, { tag: 'blk_b' });
      const c = alloc.alloc(512, { tag: 'blk_c' });
      alloc.free(a.blockId!);
      alloc.free(c.blockId!);
      const mid = alloc.free(b.blockId!);
      const snap = alloc.getSnapshot();
      const passed =
        mid.mergedLeft &&
        mid.mergedRight &&
        snap.blocks.length === 1 &&
        snap.externalFragmentationPct === 0;
      return {
        passed,
        output: `Free mid block -> mergedLeft=${mid.mergedLeft}, mergedRight=${mid.mergedRight}, coalescedSize=${mid.resultingSize} B, fragmentation=${snap.externalFragmentationPct}%`,
      };
    },
  },
  {
    id: 3,
    title: '64B cache-line false-sharing guard',
    duration: '3 min',
    concept: 'Multi-core SMP coherence isolation',
    explanation:
      'When Core 0 writes a 16B counter at 0x80400000 and Core 1 writes a 16B counter at 0x80400010, both variables sit inside the same 64-byte L1 cache line, causing MESI invalidation ping-pong. Enabling 64B cache-line alignment splits any misaligned prefix so every SMP core owns an isolated cache line.',
    qnxCode: `/* Enforce 64B cache-line boundary between SMP RTOS worker cores */
if (cache_aligned && ((uintptr_t)ptr & (CACHE_LINE_SIZE - 1U)) != 0U) {
    size_t pad = CACHE_LINE_SIZE - ((uintptr_t)ptr & (CACHE_LINE_SIZE - 1U));
    split_prefix_free_block(pool, block, pad);
}`,
    verifyLabel: 'Compare 16B packed vs 64B aligned',
    runCheck: () => {
      const packed = new TlsfAllocator(4096, 0x80400000);
      packed.alloc(16, { tag: 'c0', coreId: 0, cacheAligned: false });
      packed.alloc(16, { tag: 'c1', coreId: 1, cacheAligned: false });
      const hazardsBefore = packed.detectFalseSharing().length;

      const aligned = new TlsfAllocator(4096, 0x80400000);
      aligned.alloc(16, { tag: 'c0', coreId: 0, cacheAligned: true });
      const b2 = aligned.alloc(16, { tag: 'c1', coreId: 1, cacheAligned: true });
      const hazardsAfter = aligned.detectFalseSharing().length;

      return {
        passed: hazardsBefore === 1 && hazardsAfter === 0 && (b2.offset ?? 1) % 64 === 0,
        output: `16B packed hazards=${hazardsBefore} | 64B aligned hazards=${hazardsAfter} (c1 offset=${formatHex(0x80400000 + (b2.offset ?? 0))})`,
      };
    },
  },
  {
    id: 4,
    title: 'POSIX shm_open and mmap64 zero-copy',
    duration: '4 min',
    concept: 'Sharing physical frames across QNX PIDs',
    explanation:
      'In QNX Neutrino 8.0, sensor drivers and perception nodes exchange megabyte point clouds with zero memcpy by creating an anonymous POSIX SHM object via shm_open() + shm_ctl(SHMCTL_ANON) and mapping it into distinct virtual addresses with mmap64(). Both virtual addresses resolve to the exact same physical frame.',
    qnxCode: `int fd = shm_open("/qnx_lidar_ring", O_RDWR | O_CREAT, 0600);
shm_ctl(fd, SHMCTL_ANON | SHMCTL_PHYS, 0, slab_bytes);
void *va = mmap64(NULL, slab_bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);`,
    verifyLabel: 'Verify zero-copy PA identity',
    runCheck: () => {
      const shm = createShmRegion({
        regionId: 'cl_shm',
        shmName: '/qnx_lidar_ring',
        backingType: 'SHMCTL_ANON',
        pageSize: 65536,
        pageCount: 2,
        physContiguous: true,
        guardPagesEnabled: true,
        physBase: 0x42000000,
        mappings: [
          { pid: 1012, procName: 'devc-lidar', coreId: 0, virtBase: 0x7f100000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
          { pid: 1044, procName: 'perception', coreId: 1, virtBase: 0x7a400000, prot: 'PROT_READ', cachePolicy: 'WB', tlbShootdowns: 0 },
        ],
      });
      const p1 = probeShmAccess(shm, 1012, 256, 64, 'CPU_WRITE');
      const p2 = probeShmAccess(shm, 1044, 256, 64, 'CPU_READ');
      const passed = p1.status === 'OK_ZERO_COPY' && p1.physStart === p2.physStart;
      return {
        passed,
        output: `PID 1012 VA ${formatHex(p1.virtStart)} == PID 1044 VA ${formatHex(p2.virtStart)} -> shared PA ${formatHex(p1.physStart ?? 0)}`,
      };
    },
  },
  {
    id: 5,
    title: 'Contiguous MAP_PHYS DMA boundary check',
    duration: '4 min',
    concept: 'Preventing silent DMA corruption across 4KB pages',
    explanation:
      'Virtual memory looks contiguous to the CPU, but standard paged SHM scatters 4KB physical frames across RAM. A single-descriptor DMA engine crossing offset +4000B into the next 4KB page will corrupt unrelated kernel memory unless backed by SHMCTL_PHYS (contiguous physical RAM) or a scatter-gather descriptor list.',
    qnxCode: `/* Reserve physically contiguous RAM for single-descriptor DMA */
if (shm_ctl(fd, SHMCTL_ANON | SHMCTL_PHYS, 0, dma_bytes) != 0) {
    /* Fallback: build scatter-gather descriptors per 4KB page boundary */
}`,
    verifyLabel: 'Probe DMA page crossing fault',
    runCheck: () => {
      const scattered = createShmRegion({
        regionId: 'cl_dma_scat',
        shmName: '/qnx_imu_dma',
        backingType: 'TYPED_MEM_DMA',
        pageSize: 4096,
        pageCount: 4,
        physContiguous: false,
        guardPagesEnabled: true,
        physBase: 0x51000000,
        mappings: [
          { pid: 2010, procName: 'spi-imu', coreId: 0, virtBase: 0x60200000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'NC_DMA', tlbShootdowns: 0 },
        ],
      });
      const fault = probeShmAccess(scattered, 2010, 4000, 256, 'DMA_CONTIG');
      const sgOk = probeShmAccess(scattered, 2010, 4000, 256, 'DMA_SG');
      return {
        passed: fault.status === 'DMA_BOUNDARY_FAULT' && sgOk.status === 'OK_ZERO_COPY',
        output: `DMA_CONTIG across 4KB edge -> ${fault.status} (PFNs ${fault.pfnSequence.join('->')}) | DMA_SG -> ${sgOk.status}`,
      };
    },
  },
  {
    id: 6,
    title: 'PROT_NONE guard pages & SMP TLB shootdowns',
    duration: '3 min',
    concept: 'Deterministic overrun trapping & IPI cost',
    explanation:
      'Reserving slab_bytes + page_size with PROT_NONE and overlaying MAP_FIXED on the first slab_bytes leaves an unmapped guard page at the end. Any ring overrun triggers an immediate SIGSEGV hardware trap instead of silent corruption. Meanwhile, toggling permissions via mprotect() issues SMP TLB shootdown IPIs to remote cores.',
    qnxCode: `void *base = mmap64(NULL, slab_bytes + page_size, PROT_NONE, MAP_SHARED | MAP_ANON, NOFD, 0);
void *ring = mmap64(base, slab_bytes, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_FIXED, fd, 0);
/* Trailing page [base + slab_bytes, +page_size) remains PROT_NONE */`,
    verifyLabel: 'Trigger guard trap & TLB shootdown',
    runCheck: () => {
      const shm = createShmRegion({
        regionId: 'cl_guard',
        shmName: '/qnx_guard',
        backingType: 'SHMCTL_ANON',
        pageSize: 4096,
        pageCount: 2,
        physContiguous: true,
        guardPagesEnabled: true,
        physBase: 0x48000000,
        mappings: [
          { pid: 3001, procName: 'writer', coreId: 0, virtBase: 0x72000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
          { pid: 3002, procName: 'reader', coreId: 2, virtBase: 0x73000000, prot: 'PROT_READ | PROT_WRITE', cachePolicy: 'WB', tlbShootdowns: 0 },
        ],
      });
      const trap = probeShmAccess(shm, 3001, 8192, 1, 'CPU_WRITE');
      const tlb = triggerTlbShootdown(shm, 3001, 3002, 'PROT_READ');
      return {
        passed: trap.status === 'SIGSEGV_GUARD_TRAP' && tlb.remoteCoresInvalidated === 1,
        output: `1B overrun -> ${trap.status} | mprotect remote shootdowns=${tlb.remoteCoresInvalidated} core (${tlb.shootdownLatencyNs} ns IPI)`,
      };
    },
  },
];

export function CodelabView() {
  const [stepIdx, setStepIdx] = useState<number>(0);
  const [sizeInput, setSizeInput] = useState<number>(300);
  const [verifiedSteps, setVerifiedSteps] = useState<Record<number, { passed: boolean; output: string }>>({});

  const step = CODELAB_STEPS[stepIdx];
  const verifiedCount = Object.values(verifiedSteps).filter((v) => v.passed).length;
  const currentResult = verifiedSteps[step.id];

  const handleRunCheck = () => {
    const res = step.runCheck(sizeInput);
    setVerifiedSteps((prev) => ({ ...prev, [step.id]: res }));
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left Codelab Step List */}
      <aside className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4 lg:col-span-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-medium text-[#ededed]">
              QNX Neutrino 8.0 memory codelab
            </h2>
            <p className="text-xs text-[#85858b]">
              Interactive verification against live TLSF &amp; SHM engine
            </p>
          </div>
          <span className="rounded-md border border-[rgba(237,237,237,0.08)] bg-[#0f0f10] px-2 py-1 text-xs font-mono-tabular text-[#38bdf8]">
            {verifiedCount}/{CODELAB_STEPS.length}
          </span>
        </div>

        <nav className="space-y-1.5" aria-label="Codelab steps">
          {CODELAB_STEPS.map((s, idx) => {
            const active = idx === stepIdx;
            const passed = verifiedSteps[s.id]?.passed;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setStepIdx(idx)}
                className={`ui-transition flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs ${
                  active
                    ? 'border-[#38bdf8]/40 bg-[#232325] text-[#ededed]'
                    : 'border-transparent bg-transparent text-[#a1a1a6] hover:bg-[#232325]/50 hover:text-[#ededed]'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <span className="w-4 font-mono-tabular text-[#85858b]">
                    {s.id}.
                  </span>
                  <span className="truncate font-medium">{s.title}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 font-mono-tabular text-[11px] text-[#85858b]">
                  {passed ? (
                    <CheckCircle2 className="h-4 w-4 text-[#4cc38a]" strokeWidth={1.5} />
                  ) : (
                    <span>{s.duration}</span>
                  )}
                </span>
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Main Codelab Lesson Panel */}
      <section className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-5 lg:col-span-8">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[rgba(237,237,237,0.08)] pb-4">
          <div>
            <div className="text-xs font-mono-tabular text-[#38bdf8]">
              Step {step.id} of {CODELAB_STEPS.length} · {step.duration}
            </div>
            <h3 className="mt-1 text-lg font-medium text-[#ededed]">{step.title}</h3>
            <p className="mt-0.5 text-xs text-[#85858b]">{step.concept}</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={stepIdx === 0}
              onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
              className="ui-transition inline-flex items-center gap-1 rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#232325] px-2.5 py-1.5 text-xs text-[#ededed] disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.5} />
              Prev
            </button>
            <button
              type="button"
              disabled={stepIdx === CODELAB_STEPS.length - 1}
              onClick={() => setStepIdx((i) => Math.min(CODELAB_STEPS.length - 1, i + 1))}
              className="ui-transition inline-flex items-center gap-1 rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#232325] px-2.5 py-1.5 text-xs text-[#ededed] disabled:opacity-40"
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.5} />
            </button>
          </div>
        </div>

        <p className="mt-4 text-sm leading-6 text-[#a1a1a6]">{step.explanation}</p>

        {/* QNX C11 Reference Snippet */}
        <div className="mt-4 overflow-hidden rounded-lg border border-[rgba(237,237,237,0.08)] bg-[#0f0f10]">
          <div className="flex items-center justify-between border-b border-[rgba(237,237,237,0.08)] px-3 py-2 text-xs text-[#85858b]">
            <span className="inline-flex items-center gap-1.5 font-mono-tabular">
              <Code2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              c_reference/tlsf_shm_allocator.c
            </span>
            <span className="font-mono-tabular">QNX SDP 8.0 C11</span>
          </div>
          <pre className="overflow-x-auto p-3 text-xs leading-5 text-[#ededed] font-mono-tabular">
            <code>{step.qnxCode}</code>
          </pre>
        </div>

        {/* Interactive Lab Verification */}
        <div className="mt-4 rounded-lg border border-[rgba(237,237,237,0.08)] bg-[#141415] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#ededed]">
                <Terminal className="h-4 w-4 text-[#85858b]" strokeWidth={1.5} />
                Interactive lab check
              </span>
              {step.hasSizeInput && (
                <label className="inline-flex items-center gap-2 text-xs text-[#a1a1a6]">
                  <span>Request size (B)</span>
                  <input
                    type="number"
                    min={16}
                    max={65536}
                    value={sizeInput}
                    onChange={(e) => setSizeInput(Number(e.target.value) || 300)}
                    className="w-24 rounded-md border border-[rgba(237,237,237,0.12)] bg-[#19191b] px-2 py-1 text-xs text-[#ededed] font-mono-tabular"
                  />
                </label>
              )}
            </div>

            <button
              type="button"
              onClick={handleRunCheck}
              className="ui-transition inline-flex items-center gap-1.5 rounded-lg bg-[#ededed] px-3 py-1.5 text-xs font-medium text-[#0f0f10] hover:bg-[#d8d8dc]"
            >
              <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
              {step.verifyLabel}
            </button>
          </div>

          {currentResult && (
            <div
              className={`mt-3 rounded-md border px-3 py-2 text-xs font-mono-tabular ${
                currentResult.passed
                  ? 'border-[#4cc38a]/40 bg-[#162c22] text-[#4cc38a]'
                  : 'border-[#e5484d]/40 bg-[#2d1719] text-[#e5484d]'
              }`}
            >
              {currentResult.passed ? 'PASS: ' : 'FAIL: '}
              {currentResult.output}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
