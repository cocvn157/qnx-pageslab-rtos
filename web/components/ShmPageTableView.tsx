import { useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  Layers,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import {
  createShmRegion,
  formatHex,
  probeShmAccess,
  triggerTlbShootdown,
  type AccessProbeType,
  type PageSizeBytes,
  type ShmProbeResult,
  type ShmRegion,
} from '@shared/pageSlabEngine';

interface ShmPageTableViewProps {
  shm: ShmRegion;
  onUpdateShm: (next: ShmRegion) => void;
}

const PAGE_SIZE_OPTIONS: { value: PageSizeBytes; label: string }[] = [
  { value: 4096, label: '4 KiB (Standard)' },
  { value: 65536, label: '64 KiB (Large)' },
  { value: 2097152, label: '2 MiB (Huge)' },
];

export function ShmPageTableView({ shm, onUpdateShm }: ShmPageTableViewProps) {
  const [selectedPid, setSelectedPid] = useState<number>(shm.mappings[0]?.pid ?? 1012);
  const [probeOffset, setProbeOffset] = useState<number>(shm.pageSize - 128);
  const [probeLength, setProbeLength] = useState<number>(256);
  const [accessType, setAccessType] = useState<AccessProbeType>('DMA_CONTIG');
  const [lastProbe, setLastProbe] = useState<ShmProbeResult | null>(() =>
    probeShmAccess(shm, shm.mappings[0]?.pid ?? 1012, Math.max(0, shm.pageSize - 128), 256, 'DMA_CONTIG'),
  );

  const activePid = shm.mappings.some((m) => m.pid === selectedPid)
    ? selectedPid
    : (shm.mappings[0]?.pid ?? 1012);

  const runProbe = (
    targetShm: ShmRegion,
    pid: number,
    off: number,
    len: number,
    mode: AccessProbeType,
  ) => {
    setLastProbe(probeShmAccess(targetShm, pid, off, len, mode));
  };

  const handleToggleContiguous = () => {
    const nextPhysContig = !shm.physContiguous;
    const rebuilt = createShmRegion({
      regionId: shm.regionId,
      shmName: shm.shmName,
      backingType: nextPhysContig ? 'SHM_PHYS_CONTIG' : 'TYPED_MEM_DMA',
      pageSize: shm.pageSize,
      pageCount: shm.physFrames.length,
      physContiguous: nextPhysContig,
      guardPagesEnabled: shm.guardPagesEnabled,
      physBase: shm.physBase,
      mappings: shm.mappings,
    });
    rebuilt.totalShootdownLatencyNs = shm.totalShootdownLatencyNs;
    onUpdateShm(rebuilt);
    runProbe(rebuilt, activePid, probeOffset, probeLength, accessType);
  };

  const handlePageSizeChange = (nextSize: PageSizeBytes) => {
    const rebuilt = createShmRegion({
      regionId: shm.regionId,
      shmName: shm.shmName,
      backingType: shm.backingType,
      pageSize: nextSize,
      pageCount: shm.physFrames.length,
      physContiguous: shm.physContiguous,
      guardPagesEnabled: shm.guardPagesEnabled,
      physBase: shm.physBase,
      mappings: shm.mappings,
    });
    rebuilt.totalShootdownLatencyNs = shm.totalShootdownLatencyNs;
    const nextOff = Math.max(0, nextSize - 128);
    setProbeOffset(nextOff);
    onUpdateShm(rebuilt);
    runProbe(rebuilt, activePid, nextOff, probeLength, accessType);
  };

  const handleToggleGuard = () => {
    const updated: ShmRegion = {
      ...shm,
      guardPagesEnabled: !shm.guardPagesEnabled,
    };
    onUpdateShm(updated);
    runProbe(updated, activePid, probeOffset, probeLength, accessType);
  };

  const handleTriggerOverrun = () => {
    const off = shm.sizeBytes - 64;
    setProbeOffset(off);
    setProbeLength(128);
    setAccessType('CPU_WRITE');
    runProbe(shm, activePid, off, 128, 'CPU_WRITE');
  };

  const handleTlbShootdown = (targetPid: number) => {
    const target = shm.mappings.find((m) => m.pid === targetPid);
    if (!target) return;
    const nextProt =
      target.prot === 'PROT_READ' ? 'PROT_READ | PROT_WRITE' : 'PROT_READ';
    const res = triggerTlbShootdown(shm, activePid, targetPid, nextProt);
    onUpdateShm(res.region);
    runProbe(res.region, activePid, probeOffset, probeLength, accessType);
  };

  const probeStatusColor =
    lastProbe?.status === 'OK_ZERO_COPY'
      ? 'text-[#4cc38a]'
      : lastProbe?.status === 'DMA_BOUNDARY_FAULT'
        ? 'text-[#e5a00d]'
        : 'text-[#e5484d]';

  return (
    <div className="space-y-4">
      {/* Configuration & Controls Bar */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4 lg:col-span-7">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-medium text-[#ededed]">
                POSIX SHM &amp; mmap64 physical page table
              </h2>
              <p className="text-xs font-mono-tabular text-[#85858b]">
                {shm.shmName} · {shm.backingType} · {(shm.sizeBytes / 1024).toLocaleString()} KiB
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleToggleContiguous}
                className={`ui-transition rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  shm.physContiguous
                    ? 'border-[#38bdf8]/40 bg-[#1a3442] text-[#38bdf8]'
                    : 'border-[rgba(237,237,237,0.12)] bg-[#232325] text-[#ededed]'
                }`}
              >
                {shm.physContiguous ? 'MAP_PHYS contiguous' : 'Paged scatter'}
              </button>
              <button
                type="button"
                onClick={handleToggleGuard}
                className={`ui-transition rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  shm.guardPagesEnabled
                    ? 'border-[#4cc38a]/40 bg-[#162c22] text-[#4cc38a]'
                    : 'border-[rgba(237,237,237,0.12)] bg-[#232325] text-[#a1a1a6]'
                }`}
              >
                PROT_NONE guard {shm.guardPagesEnabled ? 'on' : 'off'}
              </button>
            </div>
          </div>

          {/* Page Size Selector */}
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <span className="text-xs text-[#85858b]">Page size</span>
            {PAGE_SIZE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => handlePageSizeChange(opt.value)}
                className={`ui-transition rounded-md border px-2.5 py-1 text-xs font-mono-tabular ${
                  shm.pageSize === opt.value
                    ? 'border-[#38bdf8] bg-[#232325] text-[#ededed]'
                    : 'border-[rgba(237,237,237,0.08)] bg-[#141415] text-[#a1a1a6] hover:text-[#ededed]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Physical Frame Grid + Guard Page */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
            {shm.physFrames.map((pfn, idx) => {
              const isSpanned =
                lastProbe !== null &&
                lastProbe.startPageIndex >= 0 &&
                idx >= lastProbe.startPageIndex &&
                idx <= lastProbe.endPageIndex;
              const isContigPrev =
                idx === 0 || pfn === shm.physFrames[idx - 1] + 1;

              return (
                <div
                  key={`${idx}-${pfn}`}
                  className={`rounded-lg border p-2.5 font-mono-tabular ${
                    isSpanned
                      ? lastProbe?.status === 'OK_ZERO_COPY'
                        ? 'border-[#38bdf8] bg-[#1a3442]'
                        : 'border-[#e5a00d] bg-[#3b2c10]'
                      : 'border-[rgba(237,237,237,0.08)] bg-[#141415]'
                  }`}
                >
                  <div className="flex items-center justify-between text-[11px] text-[#85858b]">
                    <span>Page {idx}</span>
                    <span>{isContigPrev ? 'contig' : 'jump'}</span>
                  </div>
                  <div className="mt-1 text-xs font-medium text-[#ededed]">
                    PFN 0x{pfn.toString(16).toUpperCase()}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#a1a1a6]">
                    {formatHex(pfn * shm.pageSize)}
                  </div>
                </div>
              );
            })}

            {/* Trailing Guard Page */}
            <div
              className={`rounded-lg border p-2.5 font-mono-tabular ${
                lastProbe?.status === 'SIGSEGV_GUARD_TRAP'
                  ? 'border-[#e5484d] bg-[#3b181b]'
                  : shm.guardPagesEnabled
                    ? 'border-[rgba(237,237,237,0.12)] bg-[#0f0f10]'
                    : 'border-dashed border-[rgba(237,237,237,0.08)] bg-[#141415] opacity-60'
              }`}
            >
              <div className="flex items-center justify-between text-[11px] text-[#85858b]">
                <span>Guard</span>
                <Lock className="h-3.5 w-3.5 text-[#85858b]" strokeWidth={1.5} />
              </div>
              <div className="mt-1 text-xs font-medium text-[#ededed]">
                {shm.guardPagesEnabled ? 'PROT_NONE' : 'Unmapped'}
              </div>
              <div className="mt-0.5 text-[11px] text-[#85858b]">
                {shm.guardPagesEnabled ? 'Traps overrun' : 'Disabled'}
              </div>
            </div>
          </div>
        </div>

        {/* Access Prober & Boundary Verifier */}
        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4 lg:col-span-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium text-[#ededed]">
              Virtual-to-physical &amp; DMA probe
            </h2>
            <button
              type="button"
              onClick={handleTriggerOverrun}
              className="ui-transition rounded-md border border-[#e5484d]/40 bg-[#2d1719] px-2.5 py-1 text-xs text-[#e5484d] hover:bg-[#3b1c1f]"
            >
              Test guard overrun
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs text-[#a1a1a6]">
              <span>Process (PID)</span>
              <select
                value={activePid}
                onChange={(e) => {
                  const pid = Number(e.target.value);
                  setSelectedPid(pid);
                  runProbe(shm, pid, probeOffset, probeLength, accessType);
                }}
                className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
              >
                {shm.mappings.map((m) => (
                  <option key={m.pid} value={m.pid}>
                    {m.pid} ({m.procName})
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs text-[#a1a1a6]">
              <span>Access mode</span>
              <select
                value={accessType}
                onChange={(e) => {
                  const mode = e.target.value as AccessProbeType;
                  setAccessType(mode);
                  runProbe(shm, activePid, probeOffset, probeLength, mode);
                }}
                className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
              >
                <option value="DMA_CONTIG">DMA_CONTIG (1 desc)</option>
                <option value="DMA_SG">DMA_SG (scatter-gather)</option>
                <option value="CPU_WRITE">CPU_WRITE</option>
                <option value="CPU_READ">CPU_READ</option>
              </select>
            </label>

            <label className="space-y-1 text-xs text-[#a1a1a6]">
              <span>Offset (bytes)</span>
              <input
                type="number"
                min={0}
                step={64}
                value={probeOffset}
                onChange={(e) => {
                  const off = Math.max(0, Number(e.target.value) || 0);
                  setProbeOffset(off);
                  runProbe(shm, activePid, off, probeLength, accessType);
                }}
                className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
              />
            </label>

            <label className="space-y-1 text-xs text-[#a1a1a6]">
              <span>Length (bytes)</span>
              <input
                type="number"
                min={1}
                step={64}
                value={probeLength}
                onChange={(e) => {
                  const len = Math.max(1, Number(e.target.value) || 1);
                  setProbeLength(len);
                  runProbe(shm, activePid, probeOffset, len, accessType);
                }}
                className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
              />
            </label>
          </div>

          {lastProbe && (
            <div className="mt-4 rounded-lg border border-[rgba(237,237,237,0.08)] bg-[#141415] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className={`inline-flex items-center gap-1.5 text-xs font-mono-tabular font-medium ${probeStatusColor}`}>
                  {lastProbe.status === 'OK_ZERO_COPY' ? (
                    <ShieldCheck className="h-4 w-4" strokeWidth={1.5} />
                  ) : (
                    <AlertTriangle className="h-4 w-4" strokeWidth={1.5} />
                  )}
                  {lastProbe.status}
                </span>
                <span className="text-xs font-mono-tabular text-[#85858b]">
                  {lastProbe.pagesSpanned} page(s)
                </span>
              </div>
              <p className="mt-1.5 text-xs text-[#a1a1a6]">{lastProbe.message}</p>
              <div className="mt-2.5 grid grid-cols-2 gap-2 border-t border-[rgba(237,237,237,0.06)] pt-2 text-[11px] font-mono-tabular">
                <div>
                  <span className="text-[#85858b]">VA start: </span>
                  <span className="text-[#ededed]">{formatHex(lastProbe.virtStart)}</span>
                </div>
                <div>
                  <span className="text-[#85858b]">PA start: </span>
                  <span className="text-[#38bdf8]">
                    {lastProbe.physStart !== null ? formatHex(lastProbe.physStart) : 'FAULT'}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Multi-Process Zero-Copy Mappings & SMP TLB Shootdown Table */}
      <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-[#85858b]" strokeWidth={1.5} />
            <h2 className="text-sm font-medium text-[#ededed]">
              Process virtual mappings &amp; SMP TLB shootdowns
            </h2>
          </div>
          <span className="text-xs font-mono-tabular text-[#a1a1a6]">
            Cumulative shootdown IPI latency: {shm.totalShootdownLatencyNs.toLocaleString()} ns
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[rgba(237,237,237,0.08)] text-[#85858b]">
                <th className="py-2 pr-3 font-medium">PID</th>
                <th className="py-2 pr-3 font-medium">Process</th>
                <th className="py-2 pr-3 font-medium">Core</th>
                <th className="py-2 pr-3 font-medium">Virtual base</th>
                <th className="py-2 pr-3 font-medium">Protection</th>
                <th className="py-2 pr-3 font-medium">Cache policy</th>
                <th className="py-2 pr-3 font-medium text-right">TLB shootdowns</th>
                <th className="py-2 text-right font-medium">mprotect action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(237,237,237,0.06)] font-mono-tabular">
              {shm.mappings.map((m) => (
                <tr key={m.pid} className="hover:bg-[#232325]/50">
                  <td className="py-2.5 pr-3 text-[#ededed]">{m.pid}</td>
                  <td className="py-2.5 pr-3 font-sans text-[#ededed]">{m.procName}</td>
                  <td className="py-2.5 pr-3 text-[#a1a1a6]">
                    <span className="inline-flex items-center gap-1">
                      <Cpu className="h-3.5 w-3.5 text-[#85858b]" strokeWidth={1.5} />
                      C{m.coreId}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 text-[#38bdf8]">{formatHex(m.virtBase)}</td>
                  <td className="py-2.5 pr-3 text-[#a1a1a6]">{m.prot}</td>
                  <td className="py-2.5 pr-3 text-[#a1a1a6]">{m.cachePolicy}</td>
                  <td className="py-2.5 pr-3 text-right text-[#ededed]">{m.tlbShootdowns}</td>
                  <td className="py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => handleTlbShootdown(m.pid)}
                      className="ui-transition rounded-md border border-[rgba(237,237,237,0.12)] bg-[#232325] px-2.5 py-1 font-sans text-xs text-[#ededed] hover:bg-[#2c2c30]"
                    >
                      Toggle R/W
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
