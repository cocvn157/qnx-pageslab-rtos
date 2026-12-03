# QnxPageSlab — Devpost Submission Packet

## Project Name
**QnxPageSlab** (`qnx-pageslab-rtos`)

## Tagline
Deterministic QNX 8.0 TLSF O(1) Slab Allocator, POSIX `shm_open`/`mmap64` Zero-Copy Page-Table Mapper, DMA & 64B Cache-Line Verifier, and Interactive Codelab

## Hackathon Track & Prize Targets
- **Primary Category:** Category 3 — **Low-Level Software** (`$4,000`)
- **Bonus Tracks:** **Best Codelab** (`$3,500`, `#codelab` 6-step interactive tutorial) & **Best QNX Tech** (`$3,500`, `c_reference/tlsf_shm_allocator.c` using `shm_open`, `shm_ctl(SHMCTL_ANON | SHMCTL_PHYS)`, `mmap64`, `ClockTime`, and `__builtin_clz`/`__builtin_ctz`)

## Links
- **GitHub Repository:** https://github.com/cocvn157/qnx-pageslab-rtos
- **Live Observatory:** https://cocvn157.github.io/qnx-pageslab-rtos/
- **Live QNX 8.0 Codelab (`#codelab`):** https://cocvn157.github.io/qnx-pageslab-rtos/#codelab
- **HD Demo Video (1280x720 H.264):** https://cdn.jsdelivr.net/gh/cocvn157/qnx-pageslab-rtos@media/qnx-pageslab-demo.mp4

---

## Inspiration
Deterministic RTOS systems on QNX Neutrino 8.0 require bounded memory allocation latency, corruption-free zero-copy IPC across processes, and isolation against subtle multi-core hardware pitfalls. Standard `malloc()` implementations lack strict O(1) WCET guarantees under churn; standard virtual allocations look contiguous to CPUs while breaking single-descriptor DMA across 4 KiB page boundaries; and unaligned multi-core variables silently trigger 64-byte cache-line false sharing. **QnxPageSlab** makes all three layers observable, verifiable, and teachable.

## What It Does
1. **TLSF O(1) Bitmask Matrix & Physical Slab Layout:** Live visualization of First-Level (`FL`) x Second-Level (`SL`) bitmaps and physical memory blocks with interactive `tlsf_malloc_o1()`, `free()`, bidirectional boundary-tag coalescing, `64B` cache-line alignment, and multi-core false-sharing collision detection.
2. **Zero-Copy SHM & Physical Page-Table Prober:** Models `shm_open`, `SHMCTL_ANON`, `SHM_PHYS_CONTIG` (`MAP_PHYS`), `TYPED_MEM_DMA`, and `mmap64` across `4 KiB`, `64 KiB`, and `2 MiB` pages. Includes a live virtual-to-physical address translator, single-descriptor DMA page-crossing fault detector (`DMA_BOUNDARY_FAULT`), trailing `PROT_NONE` guard-page overrun trap (`SIGSEGV_GUARD_TRAP`), and SMP TLB shootdown telemetry.
3. **Deterministic Stress & WCET Latency Harness:** Seeded RTOS churn benchmark (`500`–`5,000` operations) proving `maxLookupSteps <= 3` and reporting `p50`, `p99`, `WCET`, external fragmentation, and `64B` false-sharing counts, plus one-click telemetry JSON export.
4. **6-Step Interactive QNX Memory Codelab (`#codelab`):** Hands-on curriculum pairing C11 QNX SDP 8.0 snippets with live executable verification checks inside the browser.
5. **QNX SDP 8.0 C11 Reference (`c_reference/`):** Real `tlsf_shm_allocator.c` + `Makefile` + `README_QNX.md` targeting `qcc` (`aarch64le` and `x86_64`).

## How We Built It & Honest Scope
- **Shared Verification Engine (`shared/pageSlabEngine.ts`, `shared/scenarios.ts`):** Pure TypeScript engine verified by **47** Vitest unit & edge-case tests and `scripts/cli-bench.ts`.
- **Observatory UI (`web/`):** React 19 + Tailwind CSS v4 + `@fontsource/ibm-plex-sans` / `@fontsource/ibm-plex-mono` + `lucide-react` crafted in a calm Graphite workstation layout (`#0f0f10` / `#141415` / `#19191b` / `#38bdf8`).
- **QNX C11 Reference (`c_reference/`):** Real QNX Neutrino 8.0 C11 implementation ready for `qcc` cross-compilation. The live web observatory runs the deterministic TypeScript model in the browser so judges can verify every behavior directly without QNX hardware.
