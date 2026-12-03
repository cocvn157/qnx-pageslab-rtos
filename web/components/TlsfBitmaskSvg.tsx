import {
  SL_INDEX_COUNT,
  binKey,
  formatHex,
  getBinRangeBytes,
  type SlabBlock,
  type TlsfSnapshot,
} from '@shared/pageSlabEngine';

interface TlsfBitmaskSvgProps {
  snapshot: TlsfSnapshot;
  selectedBlockId: number | null;
  onSelectBlock: (block: SlabBlock) => void;
  highlightedBin: { fl: number; sl: number } | null;
}

const DISPLAY_FL_ROWS = 10; // FL 0..9 covers 16B up to 128 KiB cleanly

export function TlsfBitmaskSvg({
  snapshot,
  selectedBlockId,
  onSelectBlock,
  highlightedBin,
}: TlsfBitmaskSvgProps) {
  const hazardIds = new Set<number>();
  for (const h of snapshot.falseSharingHazards) {
    hazardIds.add(h.blockAId);
    hazardIds.add(h.blockBId);
  }

  return (
    <div className="space-y-4">
      {/* Physical Contiguous Pool Slab Map */}
      <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium text-[#ededed]">
              Physical slab layout ({snapshot.poolSize.toLocaleString()} B)
            </h2>
            <p className="text-xs text-[#85858b] font-mono-tabular">
              Base {formatHex(snapshot.baseAddress)} to{' '}
              {formatHex(snapshot.baseAddress + snapshot.poolSize)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#a1a1a6]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[3px] bg-[#38bdf8]" />
              Allocated
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[3px] bg-[#2a2a2e] border border-[rgba(237,237,237,0.14)]" />
              Free bin
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-[3px] bg-[#e5a00d]" />
              64B false sharing
            </span>
          </div>
        </div>

        {/* Proportional physical block strip */}
        <div
          className="flex h-11 w-full overflow-hidden rounded-lg border border-[rgba(237,237,237,0.08)] bg-[#0f0f10]"
          role="list"
          aria-label="Physical memory slab blocks"
        >
          {snapshot.blocks.map((block) => {
            const pct = Math.max(1.2, (block.size / snapshot.poolSize) * 100);
            const isSelected = block.id === selectedBlockId;
            const isHazard = !block.isFree && hazardIds.has(block.id);

            let bg = block.isFree ? '#232325' : '#264656';
            if (isHazard) bg = '#5a4214';
            if (isSelected) bg = block.isFree ? '#343438' : '#38bdf8';

            return (
              <button
                key={block.id}
                type="button"
                role="listitem"
                onClick={() => onSelectBlock(block)}
                title={`${block.tag} | ${formatHex(snapshot.baseAddress + block.offset)} | ${block.size} B | ${block.isFree ? 'FREE' : `Core ${block.coreId}`}`}
                style={{ width: `${pct}%`, backgroundColor: bg }}
                className={`ui-transition relative h-full border-r border-[#0f0f10] text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-[#38bdf8] ${
                  isSelected ? 'ring-1 ring-inset ring-[#ededed]' : ''
                }`}
              >
                {pct >= 7 && (
                  <span
                    className={`block truncate px-1.5 text-[11px] font-mono-tabular leading-[42px] ${
                      isSelected && !block.isFree
                        ? 'font-medium text-[#0f0f10]'
                        : block.isFree
                          ? 'text-[#85858b]'
                          : 'text-[#ededed]'
                    }`}
                  >
                    {block.isFree ? `free ${block.size}` : `${block.tag}`}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* 64B cache-line boundary ticks */}
        <div className="mt-2 flex items-center justify-between text-[11px] text-[#85858b] font-mono-tabular">
          <span>{formatHex(snapshot.baseAddress)}</span>
          <span>{snapshot.blocks.length} physical blocks</span>
          <span>{formatHex(snapshot.baseAddress + snapshot.poolSize)}</span>
        </div>
      </div>

      {/* TLSF FL x SL Two-Level Bitmask Matrix */}
      <div className="rounded-xl border border-[rgba(237,237,237,0.08)] bg-[#19191b] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium text-[#ededed]">
              TLSF two-level bitmask matrix (FL x SL)
            </h2>
            <p className="text-xs text-[#85858b]">
              O(1) constant lookup via hardware CLZ/CTZ bitscan across 16 subdivisions per FL class
            </p>
          </div>
          <div className="rounded-md border border-[rgba(237,237,237,0.08)] bg-[#0f0f10] px-2.5 py-1 text-xs font-mono-tabular text-[#a1a1a6]">
            fl_bitmap = {formatHex(snapshot.flBitmap, 4)}
          </div>
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[540px] space-y-1">
            {/* Column header */}
            <div className="grid grid-cols-[96px_64px_repeat(16,minmax(0,1fr))] items-center gap-1 pb-1 text-[11px] font-mono-tabular text-[#85858b]">
              <span>Class</span>
              <span>sl_map</span>
              {Array.from({ length: SL_INDEX_COUNT }, (_, sl) => (
                <span key={sl} className="text-center">
                  {sl.toString(16).toUpperCase()}
                </span>
              ))}
            </div>

            {Array.from({ length: DISPLAY_FL_ROWS }, (_, fl) => {
              const flSet = ((snapshot.flBitmap >>> fl) & 1) === 1;
              const slMask = snapshot.slBitmap[fl] ?? 0;
              const rowRange = getBinRangeBytes(fl, 0);
              const label =
                fl === 0
                  ? 'FL 0 (16–240B)'
                  : `FL ${fl} (${rowRange.min >= 1024 ? `${rowRange.min / 1024}K` : `${rowRange.min}B`})`;

              return (
                <div
                  key={fl}
                  className="grid grid-cols-[96px_64px_repeat(16,minmax(0,1fr))] items-center gap-1"
                >
                  <span
                    className={`truncate text-[11px] font-mono-tabular ${
                      flSet ? 'text-[#ededed]' : 'text-[#85858b]'
                    }`}
                  >
                    {label}
                  </span>
                  <span
                    className={`text-[11px] font-mono-tabular ${
                      flSet ? 'text-[#38bdf8]' : 'text-[#85858b]'
                    }`}
                  >
                    0x{(slMask & 0xffff).toString(16).padStart(4, '0')}
                  </span>

                  {Array.from({ length: SL_INDEX_COUNT }, (_, sl) => {
                    const isSet = ((slMask >>> sl) & 1) === 1;
                    const freeIds = snapshot.freeLists[binKey(fl, sl)] ?? [];
                    const isHighlighted =
                      highlightedBin?.fl === fl && highlightedBin?.sl === sl;
                    const range = getBinRangeBytes(fl, sl);

                    return (
                      <div
                        key={sl}
                        title={`FL=${fl}, SL=${sl} [${range.min}..${range.max} B] | ${freeIds.length} free block(s)`}
                        className={`ui-transition flex h-6 items-center justify-center rounded-[4px] border text-[10px] font-mono-tabular ${
                          isHighlighted
                            ? 'border-[#38bdf8] bg-[#38bdf8] font-medium text-[#0f0f10]'
                            : isSet
                              ? 'border-[#38bdf8]/40 bg-[#1a3442] text-[#38bdf8]'
                              : 'border-[rgba(237,237,237,0.06)] bg-[#141415] text-[#85858b]/40'
                        }`}
                      >
                        {isSet ? freeIds.length : '0'}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
