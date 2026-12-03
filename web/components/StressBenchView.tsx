import { useMemo, useState } from 'react';
import { Activity, Play } from 'lucide-react';
import {
  runStressBenchmark,
  type StressBenchmarkReport,
} from '@shared/pageSlabEngine';

export function StressBenchView() {
  const [operations, setOperations] = useState<number>(2000);
  const [poolSize, setPoolSize] = useState<number>(65536);
  const [cacheAligned, setCacheAligned] = useState<boolean>(true);
  const [seed, setSeed] = useState<number>(20260800);

  const report: StressBenchmarkReport = useMemo(
    () =>
      runStressBenchmark({
        seed,
        poolSize,
        operations,
        cacheAligned,
        maxAllocSize: 4096,
      }),
    [seed, poolSize, operations, cacheAligned],
  );

  const maxBucket = Math.max(1, ...report.histogram.map((b) => b.count));

  return (
    <div className="space-y-4">
      {/* Controls & Parameters */}
      <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-[#85858b]" strokeWidth={1.5} />
            <h2 className="text-sm font-medium text-[#ededed]">
              Deterministic RTOS churn &amp; WCET latency harness
            </h2>
          </div>
          <button
            type="button"
            onClick={() => setSeed((s) => s + 1)}
            className="ui-transition inline-flex items-center gap-1.5 rounded-lg border border-[rgba(237,237,237,0.12)] bg-[#ededed] px-3 py-1.5 text-xs font-medium text-[#0f0f10] hover:bg-[#d8d8dc]"
          >
            <Play className="h-3.5 w-3.5" strokeWidth={1.5} />
            Run next seed
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="space-y-1 text-xs text-[#a1a1a6]">
            <span>Operations</span>
            <select
              value={operations}
              onChange={(e) => setOperations(Number(e.target.value))}
              className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
            >
              <option value={500}>500 ops</option>
              <option value={2000}>2,000 ops</option>
              <option value={5000}>5,000 ops</option>
            </select>
          </label>

          <label className="space-y-1 text-xs text-[#a1a1a6]">
            <span>Pool size</span>
            <select
              value={poolSize}
              onChange={(e) => setPoolSize(Number(e.target.value))}
              className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
            >
              <option value={16384}>16 KiB</option>
              <option value={32768}>32 KiB</option>
              <option value={65536}>64 KiB</option>
            </select>
          </label>

          <label className="space-y-1 text-xs text-[#a1a1a6]">
            <span>Cache alignment</span>
            <button
              type="button"
              onClick={() => setCacheAligned((v) => !v)}
              className={`ui-transition w-full rounded-lg border px-2.5 py-1.5 text-left text-xs font-mono-tabular ${
                cacheAligned
                  ? 'border-[#4cc38a]/40 bg-[#162c22] text-[#4cc38a]'
                  : 'border-[#e5a00d]/40 bg-[#332711] text-[#e5a00d]'
              }`}
            >
              {cacheAligned ? '64B cache-aligned' : '16B packed (hazard)'}
            </button>
          </label>

          <label className="space-y-1 text-xs text-[#a1a1a6]">
            <span>PRNG seed</span>
            <input
              type="number"
              value={seed}
              onChange={(e) => setSeed(Number(e.target.value) || 1)}
              className="w-full rounded-lg border border-[rgba(237,237,237,0.1)] bg-[#141415] px-2.5 py-1.5 text-xs text-[#ededed] font-mono-tabular"
            />
          </label>
        </div>
      </div>

      {/* Stat Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
          <div className="text-xs text-[#85858b]">Max TLSF lookup steps</div>
          <div className="mt-1 text-2xl font-medium text-[#38bdf8] font-mono-tabular">
            {report.maxLookupSteps}
          </div>
          <div className="mt-1 text-xs text-[#a1a1a6]">O(1) bound &lt;= 3 ops</div>
        </div>

        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
          <div className="text-xs text-[#85858b]">p50 / p99 / WCET</div>
          <div className="mt-1 text-2xl font-medium text-[#ededed] font-mono-tabular">
            {report.wcetNs.toFixed(1)} ns
          </div>
          <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
            p50 {report.p50Ns} ns · p99 {report.p99Ns} ns
          </div>
        </div>

        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
          <div className="text-xs text-[#85858b]">Coalesce / OOM backpressure</div>
          <div className="mt-1 text-2xl font-medium text-[#ededed] font-mono-tabular">
            {report.coalesceCount}
          </div>
          <div className="mt-1 text-xs text-[#a1a1a6] font-mono-tabular">
            {report.oomBackpressureCount} OOM events handled
          </div>
        </div>

        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
          <div className="text-xs text-[#85858b]">64B false-sharing hazards</div>
          <div
            className={`mt-1 text-2xl font-medium font-mono-tabular ${
              report.falseSharingHazardCount === 0 ? 'text-[#4cc38a]' : 'text-[#e5a00d]'
            }`}
          >
            {report.falseSharingHazardCount}
          </div>
          <div className="mt-1 text-xs text-[#a1a1a6]">
            {report.cacheAligned ? 'Isolated per cache line' : 'Multi-core collision active'}
          </div>
        </div>
      </div>

      {/* Latency Distribution Chart + Run Summary Table */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4 lg:col-span-8">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-medium text-[#ededed]">
              Allocation &amp; coalesce latency histogram (2.0 GHz ARM64 QNX model)
            </h3>
            <span className="text-xs font-mono-tabular text-[#85858b]">
              {report.operations} ops
            </span>
          </div>

          <div className="space-y-2.5 pt-1">
            {report.histogram.map((bucket) => {
              const pct = Math.round((bucket.count / maxBucket) * 100);
              const isPeak = bucket.count === maxBucket;
              return (
                <div key={bucket.label} className="grid grid-cols-[72px_1fr_64px] items-center gap-3">
                  <span className="text-xs font-mono-tabular text-[#a1a1a6]">
                    {bucket.label}
                  </span>
                  <div className="h-6 w-full overflow-hidden rounded-[6px] bg-[#0f0f10] border border-[rgba(237,237,237,0.06)]">
                    <div
                      style={{ width: `${pct}%` }}
                      className={`h-full ui-transition ${
                        isPeak ? 'bg-[#38bdf8]' : 'bg-[#36363c]'
                      }`}
                    />
                  </div>
                  <span className="text-right text-xs font-mono-tabular text-[#ededed]">
                    {bucket.count}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4 lg:col-span-4">
          <h3 className="mb-3 text-sm font-medium text-[#ededed]">Run invariants</h3>
          <dl className="space-y-2.5 text-xs">
            <div className="flex items-center justify-between border-b border-[rgba(237,237,237,0.06)] pb-2">
              <dt className="text-[#85858b]">Successful allocs</dt>
              <dd className="font-mono-tabular text-[#ededed]">{report.allocSuccessCount}</dd>
            </div>
            <div className="flex items-center justify-between border-b border-[rgba(237,237,237,0.06)] pb-2">
              <dt className="text-[#85858b]">Successful frees</dt>
              <dd className="font-mono-tabular text-[#ededed]">{report.freeCount}</dd>
            </div>
            <div className="flex items-center justify-between border-b border-[rgba(237,237,237,0.06)] pb-2">
              <dt className="text-[#85858b]">Peak pool usage</dt>
              <dd className="font-mono-tabular text-[#ededed]">
                {report.peakUsedBytes.toLocaleString()} B
              </dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-[#85858b]">Final fragmentation</dt>
              <dd className="font-mono-tabular text-[#ededed]">
                {report.finalFragmentationPct}%
              </dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  );
}
