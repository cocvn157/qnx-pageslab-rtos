import { useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  Cpu,
  Download,
  HardDrive,
  Layers,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import {
  TlsfAllocator,
  formatHex,
  mappingSearch,
  type ShmRegion,
  type SlabBlock,
  type TlsfAllocResult,
  type TlsfFreeResult,
} from '@shared/pageSlabEngine';
import {
  RTOS_MEMORY_SCENARIOS,
  exportTelemetryJson,
  getScenarioById,
  type ScenarioId,
} from '@shared/scenarios';
import { TlsfBitmaskSvg } from './components/TlsfBitmaskSvg';
import { ShmPageTableView } from './components/ShmPageTableView';
import { StressBenchView } from './components/StressBenchView';
import { CodelabView } from './components/CodelabView';

type AppTab = 'allocator' | 'shm' | 'stress' | 'codelab';

function getInitialTab(): AppTab {
  if (typeof window !== 'undefined') {
    if (window.location.hash === '#codelab') return 'codelab';
    if (window.location.hash === '#shm') return 'shm';
    if (window.location.hash === '#stress') return 'stress';
  }
  return 'allocator';
}

function downloadJson(filename: string, text: string) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function App() {
  const [tab, setTab] = useState<AppTab>(getInitialTab);
  const [scenarioId, setScenarioId] = useState<ScenarioId>('lidar-zerocopy-ring');
  const [allocator, setAllocator] = useState<TlsfAllocator>(() =>
    getScenarioById('lidar-zerocopy-ring').createAllocator(),
  );
  const [shm, setShm] = useState<ShmRegion>(() =>
    getScenarioById('lidar-zerocopy-ring').createShm(),
  );
  const [version, setVersion] = useState<number>(0);

  // Interactive allocation controls
  const [reqSize, setReqSize] = useState<number>(384);
  const [reqTag, setReqTag] = useState<string>('sensor_pkt');
  const [reqCore, setReqCore] = useState<number>(1);
  const [cacheAligned, setCacheAligned] = useState<boolean>(true);
  const [selectedBlockId, setSelectedBlockId] = useState<number | null>(null);
  const [lastOpNote, setLastOpNote] = useState<string>(
    'Initialized QNX Neutrino 8.0 TLSF slab pool',
  );
  const [highlightedBin, setHighlightedBin] = useState<{ fl: number; sl: number } | null>(
    null,
  );

  useEffect(() => {
    const syncHash = () => {
      if (window.location.hash === '#codelab') setTab('codelab');
      else if (window.location.hash === '#shm') setTab('shm');
      else if (window.location.hash === '#stress') setTab('stress');
      else setTab('allocator');
    };
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, []);

  const navigateTab = (next: AppTab) => {
    setTab(next);
    const hash = next === 'allocator' ? '#' : `#${next}`;
    window.history.replaceState(null, '', hash);
  };

  const loadScenario = (id: ScenarioId) => {
    const sc = getScenarioById(id);
    setScenarioId(id);
    setAllocator(sc.createAllocator());
    setShm(sc.createShm());
    setSelectedBlockId(null);
    setHighlightedBin(null);
    setLastOpNote(`Loaded scenario: ${sc.name}`);
    setVersion((v) => v + 1);
  };

  // Derive snapshot tied to version counter
  const snapshot = version >= 0 ? allocator.getSnapshot() : allocator.getSnapshot();
  const selectedBlock =
    snapshot.blocks.find((b) => b.id === selectedBlockId) ??
    snapshot.blocks.find((b) => !b.isFree) ??
    snapshot.blocks[0] ??
    null;

  const handleAlloc = () => {
    const searchIdx = mappingSearch(Math.max(16, reqSize));
    const res: TlsfAllocResult = allocator.alloc(reqSize, {
      tag: reqTag.trim() || `slab_${snapshot.allocCount + 1}`,
      ownerPid: 1012 + reqCore * 10,
      coreId: reqCore,
      cacheAligned,
    });
    setHighlightedBin({ fl: searchIdx.fl, sl: searchIdx.sl });
    if (res.ok && res.blockId !== null) {
      setSelectedBlockId(res.blockId);
      setLastOpNote(
        `alloc(${reqSize}B) -> ${formatHex(snapshot.baseAddress + (res.offset ?? 0))} (${res.size}B, ${res.lookupSteps} bitmask steps, ${res.wcetCycles} cycles)`,
      );
    } else {
      setLastOpNote(
        `${res.status}: requested ${res.size}B, largest contiguous free ${snapshot.largestFreeBlockBytes}B`,
      );
    }
    setVersion((v) => v + 1);
  };

  const handleFree = (blockId: number) => {
    const res: TlsfFreeResult = allocator.free(blockId);
    if (res.ok) {
      setHighlightedBin({ fl: res.fl, sl: res.sl });
      setSelectedBlockId(res.resultingBlockId);
      const merges: string[] = [];
      if (res.mergedLeft) merges.push('left');
      if (res.mergedRight) merges.push('right');
      setLastOpNote(
        `free(#${blockId}) -> bin (${res.fl},${res.sl}) ${res.resultingSize}B${
          merges.length > 0 ? ` · coalesced ${merges.join('+')}` : ''
        }`,
      );
      setVersion((v) => v + 1);
    }
  };

  const handleSelectBlock = (block: SlabBlock) => {
    setSelectedBlockId(block.id);
    setHighlightedBin({ fl: block.fl, sl: block.sl });
  };

  const hasHazards = snapshot.falseSharingHazards.length > 0 || snapshot.oomCount > 0;
  const statusDotColor =
    snapshot.oomCount > 0
      ? '#e5484d'
      : snapshot.falseSharingHazards.length > 0
        ? '#e5a00d'
        : '#4cc38a';
  const statusText =
    snapshot.oomCount > 0
      ? 'OOM backpressure triggered'
      : snapshot.falseSharingHazards.length > 0
        ? `${snapshot.falseSharingHazards.length} false-sharing hazard`
        : `O(1) <= ${Math.max(1, snapshot.maxLookupSteps)} steps verified`;

  return (
    <div className="min-h-screen bg-[#141415] text-[#ededed]">
      {/* Top Bar */}
      <header className="border-b border-[rgba(237,237,237,0.08)] bg-[#0f0f10]">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[rgba(237,237,237,0.12)] bg-[#19191b]">
              <HardDrive className="h-4 w-4 text-[#38bdf8]" strokeWidth={1.5} />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-semibold tracking-tight text-[#ededed]">
                  QnxPageSlab
                </h1>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(237,237,237,0.08)] bg-[#19191b] px-2 py-0.5 text-xs font-mono-tabular text-[#a1a1a6]">
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: statusDotColor }}
                  />
                  {statusText}
                </span>
              </div>
              <p className="text-xs text-[#85858b]">
                QNX Neutrino 8.0 TLSF O(1) allocator &amp; zero-copy SHM observatory
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Memory scenario"
              value={scenarioId}
              onChange={(e) => loadScenario(e.target.value as ScenarioId)}
              className="rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#19191b] px-2.5 py-1.5 text-xs text-[#ededed]"
            >
              {RTOS_MEMORY_SCENARIOS.map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => loadScenario(scenarioId)}
              className="ui-transition inline-flex items-center gap-1.5 rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#232325] px-2.5 py-1.5 text-xs text-[#ededed] hover:bg-[#2c2c30]"
            >
              <RotateCcw className="h-3.5 w-3.5 text-[#a1a1a6]" strokeWidth={1.5} />
              Reset
            </button>

            <button
              type="button"
              onClick={() =>
                downloadJson(
                  `qnx-pageslab-${scenarioId}.json`,
                  exportTelemetryJson(scenarioId, snapshot, shm),
                )
              }
              className="ui-transition inline-flex items-center gap-1.5 rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#232325] px-2.5 py-1.5 text-xs text-[#ededed] hover:bg-[#2c2c30]"
            >
              <Download className="h-3.5 w-3.5 text-[#a1a1a6]" strokeWidth={1.5} />
              Export JSON
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="mx-auto flex max-w-[1440px] gap-1 overflow-x-auto px-4 sm:px-6">
          {[
            { id: 'allocator' as const, label: 'Allocator & bitmask', icon: Cpu },
            { id: 'shm' as const, label: 'Zero-copy SHM', icon: Layers },
            { id: 'stress' as const, label: 'Stress & latency', icon: Activity },
            { id: 'codelab' as const, label: 'Codelab', icon: BookOpen },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTab(item.id)}
                className={`ui-transition inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-xs font-medium ${
                  active
                    ? 'border-[#38bdf8] text-[#ededed]'
                    : 'border-transparent text-[#85858b] hover:text-[#ededed]'
                }`}
              >
                <Icon className="h-4 w-4" strokeWidth={1.5} />
                {item.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-[1440px] space-y-4 px-4 py-5 sm:px-6">
        {/* KPI Strip (Visible across Allocator & SHM tabs) */}
        {(tab === 'allocator' || tab === 'shm') && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
              <div className="text-xs text-[#85858b]">WCET lookup bound</div>
              <div className="mt-1 text-2xl font-medium text-[#38bdf8] font-mono-tabular">
                {snapshot.maxWcetCycles} cycles
              </div>
              <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
                Max {snapshot.maxLookupSteps} bitmap ops (O(1))
              </div>
            </div>

            <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
              <div className="text-xs text-[#85858b]">Pool utilization</div>
              <div className="mt-1 text-2xl font-medium text-[#ededed] font-mono-tabular">
                {Math.round((snapshot.totalAllocatedBytes / snapshot.poolSize) * 100)}%
              </div>
              <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
                {snapshot.totalAllocatedBytes.toLocaleString()} / {snapshot.poolSize.toLocaleString()} B
              </div>
            </div>

            <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
              <div className="text-xs text-[#85858b]">External fragmentation</div>
              <div className="mt-1 text-2xl font-medium text-[#ededed] font-mono-tabular">
                {snapshot.externalFragmentationPct}%
              </div>
              <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
                {snapshot.coalesceCount} coalesces · {snapshot.splitCount} splits
              </div>
            </div>

            <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
              <div className="text-xs text-[#85858b]">64B cache-line hazards</div>
              <div
                className={`mt-1 text-2xl font-medium font-mono-tabular ${
                  hasHazards ? 'text-[#e5a00d]' : 'text-[#4cc38a]'
                }`}
              >
                {snapshot.falseSharingHazards.length}
              </div>
              <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
                {snapshot.oomCount} OOM backpressure event(s)
              </div>
            </div>
          </div>
        )}

        {tab === 'allocator' && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="space-y-4 lg:col-span-8">
              <TlsfBitmaskSvg
                snapshot={snapshot}
                selectedBlockId={selectedBlock?.id ?? null}
                onSelectBlock={handleSelectBlock}
                highlightedBin={highlightedBin}
              />

              {/* Active False-Sharing Hazards (if any) */}
              {snapshot.falseSharingHazards.length > 0 && (
                <div className="rounded-xl border border-[#e5a00d]/40 bg-[#261f11] p-4">
                  <h3 className="text-xs font-medium text-[#e5a00d]">
                    64B cache-line false-sharing collisions detected
                  </h3>
                  <ul className="mt-2 space-y-1 text-xs font-mono-tabular text-[#ededed]">
                    {snapshot.falseSharingHazards.map((h) => (
                      <li key={`${h.cacheLineIndex}-${h.blockAId}-${h.blockBId}`}>
                        Line {h.cacheLineAddressHex}: {h.blockATag} (Core {h.coreA}) collides with{' '}
                        {h.blockBTag} (Core {h.coreB})
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Right Control & Block Inspector Column */}
            <div className="space-y-4 lg:col-span-4">
              <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
                <h2 className="text-sm font-medium text-[#ededed]">Allocate slab block</h2>
                <p className="mt-0.5 text-xs text-[#85858b] font-mono-tabular">
                  {lastOpNote}
                </p>

                <div className="mt-3 grid grid-cols-2 gap-3">
                  <label className="space-y-1 text-xs text-[#a1a1a6]">
                    <span>Size (bytes)</span>
                    <input
                      type="number"
                      min={16}
                      max={16384}
                      step={16}
                      value={reqSize}
                      onChange={(e) => setReqSize(Math.max(1, Number(e.target.value) || 16))}
                      className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
                    />
                  </label>

                  <label className="space-y-1 text-xs text-[#a1a1a6]">
                    <span>CPU core</span>
                    <select
                      value={reqCore}
                      onChange={(e) => setReqCore(Number(e.target.value))}
                      className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
                    >
                      <option value={0}>Core 0 (ISR)</option>
                      <option value={1}>Core 1 (Perception)</option>
                      <option value={2}>Core 2 (Planner)</option>
                      <option value={3}>Core 3 (Telemetry)</option>
                    </select>
                  </label>

                  <label className="space-y-1 text-xs text-[#a1a1a6]">
                    <span>Block tag</span>
                    <input
                      type="text"
                      maxLength={18}
                      value={reqTag}
                      onChange={(e) => setReqTag(e.target.value)}
                      className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
                    />
                  </label>

                  <label className="space-y-1 text-xs text-[#a1a1a6]">
                    <span>Alignment</span>
                    <button
                      type="button"
                      onClick={() => setCacheAligned((v) => !v)}
                      className={`ui-transition w-full rounded-lg border px-2.5 py-1.5 text-left text-xs font-mono-tabular ${
                        cacheAligned
                          ? 'border-[#4cc38a]/40 bg-[#162c22] text-[#4cc38a]'
                          : 'border-[rgba(237,237,237,0.1)] bg-[#141415] text-[#a1a1a6]'
                      }`}
                    >
                      {cacheAligned ? '64B cache-line' : '16B minimum'}
                    </button>
                  </label>
                </div>

                <button
                  type="button"
                  onClick={handleAlloc}
                  className="ui-transition mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#ededed] px-3 py-2 text-xs font-medium text-[#0f0f10] hover:bg-[#d8d8dc]"
                >
                  <Plus className="h-4 w-4" strokeWidth={1.5} />
                  tlsf_malloc_o1({reqSize})
                </button>
              </div>

              {/* Physical Block Table */}
              <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
                <h2 className="mb-3 text-sm font-medium text-[#ededed]">
                  Active physical blocks ({snapshot.blocks.length})
                </h2>

                <div className="max-h-[300px] space-y-1.5 overflow-y-auto pr-1">
                  {snapshot.blocks.map((block) => {
                    const active = block.id === selectedBlock?.id;
                    return (
                      <div
                        key={block.id}
                        onClick={() => handleSelectBlock(block)}
                        className={`ui-transition flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                          active
                            ? 'border-[#38bdf8]/50 bg-[#232325]'
                            : 'border-[rgba(237,237,237,0.06)] bg-[#141415] hover:bg-[#232325]/60'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 font-mono-tabular">
                            <span
                              className={`h-2 w-2 rounded-full ${
                                block.isFree ? 'bg-[#85858b]' : 'bg-[#38bdf8]'
                              }`}
                            />
                            <span className="truncate font-medium text-[#ededed]">
                              {block.isFree ? `FREE_BIN(${block.fl},${block.sl})` : block.tag}
                            </span>
                          </div>
                          <div className="mt-0.5 pl-4 text-[11px] font-mono-tabular text-[#85858b]">
                            {formatHex(snapshot.baseAddress + block.offset)} · {block.size} B
                            {!block.isFree ? ` · C${block.coreId}` : ''}
                          </div>
                        </div>

                        {!block.isFree && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleFree(block.id);
                            }}
                            title={`Free ${block.tag}`}
                            className="ui-transition inline-flex shrink-0 items-center gap-1 rounded-md border border-[rgba(237,237,237,0.1)] bg-[#232325] px-2 py-1 text-[11px] text-[#ededed] hover:border-[#e5484d]/50 hover:text-[#e5484d]"
                          >
                            <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                            Free
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === 'shm' && <ShmPageTableView shm={shm} onUpdateShm={setShm} />}
        {tab === 'stress' && <StressBenchView />}
        {tab === 'codelab' && <CodelabView />}
      </main>
    </div>
  );
}
