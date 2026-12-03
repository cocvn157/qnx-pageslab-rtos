# QnxPageSlab — QNX Neutrino 8.0 C Reference (`c_reference/`)

`tlsf_shm_allocator.c` implements the native QNX SDP 8.0 reference backing the interactive **QnxPageSlab** observatory:

- **O(1) TLSF Allocator:** Uses `__builtin_clz` / `__builtin_ctz` (`qnx_fls32` / `qnx_ctz32`) over a two-level bitmask (`FL_INDEX_COUNT = 15`, `SL_INDEX_COUNT = 16`) with physical boundary-tag coalescing and zero heap locks inside a pre-mapped slab.
- **Physically Contiguous Guarded SHM:** Uses `shm_open`, `shm_ctl(..., SHMCTL_ANON | SHMCTL_PHYS, ...)`, and `mmap64` with a trailing `PROT_NONE` guard page (`MAP_FIXED` carve-out inside a reserved VA window) to catch ring buffer overruns deterministically via `SIGSEGV`.
- **High-Resolution Timing:** Uses `ClockTime(CLOCK_MONOTONIC, NULL, &nsec)` under `#ifdef __QNXNTO__`.

## Building on QNX SDP 8.0

```bash
source ~/qnx800/qnxsdp-env.sh
cd c_reference
make qnx-arm64   # or: make qnx-x64
```

Copy `tlsf_shm_test` to your QNX Neutrino 8.0 target (`/tmp/tlsf_shm_test`) and execute:

```sh
/tmp/tlsf_shm_test
```
