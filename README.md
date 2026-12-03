# QnxPageSlab (`qnx-pageslab-rtos`)

**Deterministic QNX Neutrino 8.0 TLSF O(1) Slab Allocator, POSIX `shm_open` / `mmap64` Zero-Copy Page-Table Mapper, DMA & 64B Cache-Line Verifier, and Interactive Codelab**

[![License: MIT](https://img.shields.io/badge/License-MIT-38BDF8.svg)](./LICENSE)
- **Live Observatory:** https://cocvn157.github.io/qnx-pageslab-rtos/
- **Interactive QNX 8.0 Codelab (`#codelab`):** https://cocvn157.github.io/qnx-pageslab-rtos/#codelab
- **HD 720p Demo Video:** https://cdn.jsdelivr.net/gh/cocvn157/qnx-pageslab-rtos@media/qnx-pageslab-demo.mp4

---

## Problem & Category 3 Focus (Low-Level Software)

Real-time QNX Neutrino 8.0 workloads — autonomous LiDAR point-cloud rings, high-rate SPI IMU DMA pipelines, and multi-core SMP telemetry — fail subtly when dynamic heap allocation exceeds worst-case execution time (WCET), when cross-process shared memory crosses non-contiguous physical 4 KiB page boundaries during single-descriptor DMA, or when adjacent 16 B allocations from separate CPU cores collide inside the same 64 B L1 cache line.

**QnxPageSlab** pairs a deterministic TypeScript/React kernel-memory observatory with real **QNX SDP 8.0** C11 target source code (`c_reference/tlsf_shm_allocator.c`) to inspect, fault-inject, benchmark, and teach deterministic RTOS memory management.

---

## Architecture & Core Capabilities

1. **TLSF O(1) Real-Time Slab Allocator (`shared/pageSlabEngine.ts`):**
   - **Two-Level Segregated Fit (TLSF 3.1):** First-Level power-of-two classes (`FL`) and 16-way Second-Level linear subdivisions (`SL`) indexed by hardware `CLZ`/`CTZ` bitscans, guaranteeing `lookupSteps <= 3` regardless of heap fragmentation.
   - **Boundary-Tag Splitting & Coalescing:** Constant-time merge with both left and right physical neighbors on `free()`, preserving the invariant that no two adjacent physical blocks remain free.
   - **64B Cache-Line Isolation & False-Sharing Detector:** Optional `64B` alignment prefix-splitting plus real-time detection of multi-core (`Core 0..3`) collisions sharing the same `64B` cache line.
   - **OOM Backpressure Telemetry:** Structured `OOM_BACKPRESSURE` reporting with largest contiguous free block and external fragmentation percentage.

2. **POSIX SHM Zero-Copy Page-Table & DMA Mapper (`shared/pageSlabEngine.ts`):**
   - Models `shm_open`, `SHMCTL_ANON`, `SHM_PHYS_CONTIG` (`MAP_PHYS`), `TYPED_MEM_DMA`, and multi-process `mmap64` across `4 KiB`, `64 KiB`, and `2 MiB` pages.
   - **Virtual-to-Physical Probe:** Verifies zero-copy physical frame sharing across distinct PIDs, traps `PROT_NONE` trailing guard-page overruns (`SIGSEGV_GUARD_TRAP`), flags `PROT_READ` write faults (`SIGSEGV_PROT_FAULT`), and detects single-descriptor `DMA_CONTIG` boundary crossings over non-contiguous PFNs (`DMA_BOUNDARY_FAULT`).
   - **SMP TLB Shootdown Telemetry:** Simulates `mprotect` remote-core IPI invalidation counts and latency overhead (`ns`).

3. **Real QNX Neutrino 8.0 C11 Reference (`c_reference/`):**
   - [`c_reference/tlsf_shm_allocator.c`](./c_reference/tlsf_shm_allocator.c): Implements TLSF `__builtin_clz` / `__builtin_ctz` bitmask allocator, `shm_open` + `shm_ctl(..., SHMCTL_ANON | SHMCTL_PHYS, ...)` + `mmap64` trailing `PROT_NONE` guard page, and `ClockTime(CLOCK_MONOTONIC, ...)` timing under `#ifdef __QNXNTO__`.
   - [`c_reference/Makefile`](./c_reference/Makefile) & [`c_reference/README_QNX.md`](./c_reference/README_QNX.md): Ready for `qcc -Vgcc_ntoaarch64le` or `qcc -Vgcc_ntox86_64`.

4. **6-Step Interactive QNX Memory Codelab (`#codelab`):**
   - Step-by-step hands-on curriculum covering O(1) bitscans, boundary-tag coalescing, 64B false-sharing guards, POSIX SHM zero-copy translation, contiguous `MAP_PHYS` DMA checks, and `PROT_NONE` guard pages + SMP TLB shootdowns — each verified interactively against the live engine.

5. **CLI Benchmark & Test Suite:**
   - `scripts/cli-bench.ts` outputs deterministic JSON stress metrics (`p50`, `p99`, `wcetNs`, `maxLookupSteps <= 3`).
   - `tests/pageSlab.test.ts` contains **47** deterministic Vitest unit and edge-case tests.

---

## Simulation vs. QNX Target Scope (Honest Disclosure)

- The browser observatory (`web/`) and CLI benchmark (`scripts/cli-bench.ts`) execute the deterministic TypeScript TLSF & SHM page-table models (`shared/`) on the host so judges can inspect bitmasks, fault-inject DMA/guard overruns, and complete `#codelab` in any browser without QNX hardware.
- `c_reference/` provides the real QNX SDP 8.0 C11 source (`shm_open`, `shm_ctl`, `mmap64`, `ClockTime`, `__builtin_clz`/`__builtin_ctz`) for `qcc` cross-compilation. Because QNX SDP 8.0 `qcc` is not installed on this Windows build host, `c_reference/` is shipped as target source rather than pre-compiled QNX binaries.

---

## Local Development & Verification

```bash
npm install
npx tsc --noEmit
npx vitest run
npm run build
```

Run the CLI benchmark:

```bash
npx tsx scripts/cli-bench.ts
```

---

## License

MIT License — Copyright (c) 2026 Luu Quoc Trung ([@cocvn157](https://github.com/cocvn157)). See [LICENSE](./LICENSE).
