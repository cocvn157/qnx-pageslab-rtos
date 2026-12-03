/*
 * QnxPageSlab — QNX Neutrino 8.0 Deterministic TLSF O(1) Allocator & POSIX SHM Reference
 * Copyright (c) 2026 Luu Quoc Trung (@cocvn157) — MIT License
 *
 * Targets QNX SDP 8.0 (qcc -Vgcc_ntoaarch64le / -Vgcc_ntox86_64) and compiles
 * cleanly with standard POSIX toolchains for host verification.
 */

#define _POSIX_C_SOURCE 200809L
#define _FILE_OFFSET_BITS 64

#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <time.h>

#ifdef __QNXNTO__
#include <sys/neutrino.h>
#include <sys/syspage.h>
#endif

#define SL_INDEX_COUNT_LOG2 4U
#define SL_INDEX_COUNT      (1U << SL_INDEX_COUNT_LOG2)
#define ALIGN_SIZE_LOG2     4U
#define ALIGN_SIZE          (1U << ALIGN_SIZE_LOG2)
#define FL_INDEX_SHIFT      (SL_INDEX_COUNT_LOG2 + ALIGN_SIZE_LOG2) /* 8 => 256B small block */
#define SMALL_BLOCK_SIZE    (1U << FL_INDEX_SHIFT)
#define FL_INDEX_MAX        22U
#define FL_INDEX_COUNT      (FL_INDEX_MAX - FL_INDEX_SHIFT + 1U)
#define CACHE_LINE_SIZE     64U

#define BLOCK_CURR_FREE_BIT (1U << 0)
#define BLOCK_PREV_FREE_BIT (1U << 1)
#define BLOCK_SIZE_MASK     (~(BLOCK_CURR_FREE_BIT | BLOCK_PREV_FREE_BIT))

typedef struct tlsf_block_header {
    struct tlsf_block_header *prev_phys_block;
    size_t size; /* Lower 2 bits hold curr_free and prev_free flags */
    struct tlsf_block_header *next_free;
    struct tlsf_block_header *prev_free;
} tlsf_block_header_t;

typedef struct tlsf_pool {
    uint32_t fl_bitmap;
    uint32_t sl_bitmap[FL_INDEX_COUNT];
    tlsf_block_header_t *blocks[FL_INDEX_COUNT][SL_INDEX_COUNT];
    void *pool_base;
    size_t pool_bytes;
    uint64_t alloc_count;
    uint64_t free_count;
    uint64_t coalesce_count;
    uint32_t max_lookup_steps;
} tlsf_pool_t;

static inline uint32_t qnx_ctz32(uint32_t word) {
    return word ? (uint32_t)__builtin_ctz(word) : 32U;
}

static inline uint32_t qnx_fls32(uint32_t word) {
    return word ? (31U - (uint32_t)__builtin_clz(word)) : 0U;
}

static inline uint64_t qnx_monotonic_ns(void) {
#ifdef __QNXNTO__
    uint64_t nsec = 0;
    ClockTime(CLOCK_MONOTONIC, NULL, &nsec);
    return nsec;
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ((uint64_t)ts.tv_sec * 1000000000ULL) + (uint64_t)ts.tv_nsec;
#endif
}

static inline size_t block_get_size(const tlsf_block_header_t *b) {
    return b->size & BLOCK_SIZE_MASK;
}

static inline void block_set_size(tlsf_block_header_t *b, size_t size) {
    b->size = (size & BLOCK_SIZE_MASK) | (b->size & ~BLOCK_SIZE_MASK);
}

static inline bool block_is_free(const tlsf_block_header_t *b) {
    return (b->size & BLOCK_CURR_FREE_BIT) != 0;
}

static inline void block_set_free(tlsf_block_header_t *b, bool is_free) {
    if (is_free) {
        b->size |= BLOCK_CURR_FREE_BIT;
    } else {
        b->size &= ~BLOCK_CURR_FREE_BIT;
    }
}

static inline tlsf_block_header_t *block_next_phys(const tlsf_block_header_t *b) {
    return (tlsf_block_header_t *)((uint8_t *)b + sizeof(size_t) * 2U + block_get_size(b));
}

static inline void mapping_insert(size_t size, uint32_t *out_fl, uint32_t *out_sl) {
    if (size < SMALL_BLOCK_SIZE) {
        *out_fl = 0U;
        *out_sl = (uint32_t)(size >> ALIGN_SIZE_LOG2);
    } else {
        uint32_t raw_fl = qnx_fls32((uint32_t)size);
        *out_sl = (uint32_t)((size >> (raw_fl - SL_INDEX_COUNT_LOG2)) ^ (1U << SL_INDEX_COUNT_LOG2));
        uint32_t adj_fl = raw_fl - FL_INDEX_SHIFT + 1U;
        *out_fl = adj_fl < FL_INDEX_COUNT ? adj_fl : (FL_INDEX_COUNT - 1U);
    }
}

static inline void mapping_search(size_t size, uint32_t *out_fl, uint32_t *out_sl) {
    if (size >= SMALL_BLOCK_SIZE) {
        uint32_t raw_fl = qnx_fls32((uint32_t)size);
        size_t round = ((size_t)1U << (raw_fl - SL_INDEX_COUNT_LOG2)) - 1U;
        size += round;
    } else {
        size = (size + ALIGN_SIZE - 1U) & ~(ALIGN_SIZE - 1U);
    }
    mapping_insert(size, out_fl, out_sl);
}

static void insert_free_block(tlsf_pool_t *pool, tlsf_block_header_t *block) {
    uint32_t fl = 0U, sl = 0U;
    mapping_insert(block_get_size(block), &fl, &sl);

    tlsf_block_header_t *head = pool->blocks[fl][sl];
    block->next_free = head;
    block->prev_free = NULL;
    if (head != NULL) {
        head->prev_free = block;
    }
    pool->blocks[fl][sl] = block;
    pool->sl_bitmap[fl] |= (1U << sl);
    pool->fl_bitmap |= (1U << fl);
    block_set_free(block, true);
}

static void remove_free_block(tlsf_pool_t *pool, tlsf_block_header_t *block) {
    uint32_t fl = 0U, sl = 0U;
    mapping_insert(block_get_size(block), &fl, &sl);

    if (block->prev_free != NULL) {
        block->prev_free->next_free = block->next_free;
    } else {
        pool->blocks[fl][sl] = block->next_free;
    }
    if (block->next_free != NULL) {
        block->next_free->prev_free = block->prev_free;
    }
    if (pool->blocks[fl][sl] == NULL) {
        pool->sl_bitmap[fl] &= ~(1U << sl);
        if (pool->sl_bitmap[fl] == 0U) {
            pool->fl_bitmap &= ~(1U << fl);
        }
    }
    block_set_free(block, false);
}

static tlsf_block_header_t *find_suitable_block(tlsf_pool_t *pool, uint32_t fl, uint32_t sl) {
    uint32_t sl_map = pool->sl_bitmap[fl] & (~0U << sl);
    uint32_t steps = 1U;

    if (sl_map == 0U) {
        uint32_t fl_map = pool->fl_bitmap & (~0U << (fl + 1U));
        if (fl_map == 0U) {
            pool->max_lookup_steps = pool->max_lookup_steps < 2U ? 2U : pool->max_lookup_steps;
            return NULL;
        }
        fl = qnx_ctz32(fl_map);
        sl_map = pool->sl_bitmap[fl];
        steps = 3U;
    }

    uint32_t found_sl = qnx_ctz32(sl_map);
    if (steps > pool->max_lookup_steps) {
        pool->max_lookup_steps = steps;
    }
    return pool->blocks[fl][found_sl];
}

int tlsf_pool_init(tlsf_pool_t *pool, void *mem, size_t bytes) {
    if (!pool || !mem || bytes < 256U) {
        return -EINVAL;
    }
    memset(pool, 0, sizeof(*pool));
    pool->pool_base = mem;
    pool->pool_bytes = bytes;

    size_t hdr_overhead = sizeof(size_t) * 2U;
    size_t usable = (bytes - hdr_overhead * 2U) & ~(ALIGN_SIZE - 1U);

    tlsf_block_header_t *first = (tlsf_block_header_t *)mem;
    first->prev_phys_block = NULL;
    first->size = usable;
    insert_free_block(pool, first);

    /* Sentinel zero-size epilogue block at pool end */
    tlsf_block_header_t *sentinel = block_next_phys(first);
    sentinel->prev_phys_block = first;
    sentinel->size = 0U; /* Curr free = 0 */
    return 0;
}

void *tlsf_malloc_o1(tlsf_pool_t *pool, size_t size) {
    if (!pool || size == 0U) {
        return NULL;
    }
    size_t aligned = (size + ALIGN_SIZE - 1U) & ~(ALIGN_SIZE - 1U);
    if (aligned < sizeof(tlsf_block_header_t *)*2U) {
        aligned = ALIGN_SIZE;
    }

    uint32_t fl = 0U, sl = 0U;
    mapping_search(aligned, &fl, &sl);
    tlsf_block_header_t *block = find_suitable_block(pool, fl, sl);
    if (!block) {
        return NULL;
    }
    remove_free_block(pool, block);

    size_t total_size = block_get_size(block);
    size_t min_split = sizeof(tlsf_block_header_t);
    if (total_size >= aligned + min_split) {
        size_t rem_size = total_size - aligned - (sizeof(size_t) * 2U);
        block_set_size(block, aligned);
        tlsf_block_header_t *rem = block_next_phys(block);
        rem->prev_phys_block = block;
        rem->size = rem_size;
        tlsf_block_header_t *after = block_next_phys(rem);
        after->prev_phys_block = rem;
        insert_free_block(pool, rem);
    }

    pool->alloc_count++;
    return (void *)((uint8_t *)block + sizeof(size_t) * 2U);
}

void tlsf_free_o1(tlsf_pool_t *pool, void *ptr) {
    if (!pool || !ptr) {
        return;
    }
    tlsf_block_header_t *block = (tlsf_block_header_t *)((uint8_t *)ptr - sizeof(size_t) * 2U);

    if (block->prev_phys_block != NULL && block_is_free(block->prev_phys_block)) {
        tlsf_block_header_t *prev = block->prev_phys_block;
        remove_free_block(pool, prev);
        block_set_size(prev, block_get_size(prev) + sizeof(size_t) * 2U + block_get_size(block));
        block = prev;
        pool->coalesce_count++;
    }

    tlsf_block_header_t *next = block_next_phys(block);
    if (block_get_size(next) > 0U && block_is_free(next)) {
        remove_free_block(pool, next);
        block_set_size(block, block_get_size(block) + sizeof(size_t) * 2U + block_get_size(next));
        tlsf_block_header_t *after = block_next_phys(block);
        after->prev_phys_block = block;
        pool->coalesce_count++;
    } else {
        next->prev_phys_block = block;
    }

    insert_free_block(pool, block);
    pool->free_count++;
}

/*
 * Open and map a QNX Neutrino 8.0 POSIX shared-memory slab with optional
 * SHMCTL_ANON | SHMCTL_PHYS physically contiguous backing and trailing PROT_NONE guard page.
 */
void *qnx_open_guarded_shm_slab(const char *shm_name, size_t slab_bytes, size_t page_size, int *out_fd) {
    size_t total_map_bytes = slab_bytes + page_size;
#ifdef __QNXNTO__
    int fd = shm_open(shm_name, O_RDWR | O_CREAT | O_EXCL, 0600);
    if (fd < 0 && errno == EEXIST) {
        shm_unlink(shm_name);
        fd = shm_open(shm_name, O_RDWR | O_CREAT, 0600);
    }
    if (fd < 0) {
        return MAP_FAILED;
    }
    /* Request physically contiguous anonymous memory for zero-copy DMA rings */
    if (shm_ctl(fd, SHMCTL_ANON | SHMCTL_PHYS, 0, slab_bytes) != 0) {
        if (ftruncate(fd, (off_t)slab_bytes) != 0) {
            close(fd);
            return MAP_FAILED;
        }
    }
    void *base = mmap64(NULL, total_map_bytes, PROT_NONE, MAP_SHARED | MAP_ANON, NOFD, 0);
    if (base == MAP_FAILED) {
        close(fd);
        return MAP_FAILED;
    }
    void *mapped = mmap64(base, slab_bytes, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_FIXED, fd, 0);
    if (mapped == MAP_FAILED) {
        munmap(base, total_map_bytes);
        close(fd);
        return MAP_FAILED;
    }
    *out_fd = fd;
    return mapped;
#else
    (void)shm_name;
    void *base = mmap(NULL, total_map_bytes, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (base == MAP_FAILED) {
        return MAP_FAILED;
    }
    if (mprotect(base, slab_bytes, PROT_READ | PROT_WRITE) != 0) {
        munmap(base, total_map_bytes);
        return MAP_FAILED;
    }
    *out_fd = -1;
    return base;
#endif
}

int main(void) {
    const size_t slab_bytes = 65536U;
    const size_t page_size = 4096U;
    int shm_fd = -1;
    void *slab_mem = qnx_open_guarded_shm_slab("/qnx_pageslab_ring", slab_bytes, page_size, &shm_fd);
    if (slab_mem == MAP_FAILED) {
        perror("qnx_open_guarded_shm_slab");
        return 1;
    }

    tlsf_pool_t pool;
    if (tlsf_pool_init(&pool, slab_mem, slab_bytes) != 0) {
        fprintf(stderr, "tlsf_pool_init failed\n");
        return 1;
    }

    void *ptrs[64] = {0};
    uint64_t t0 = qnx_monotonic_ns();
    for (int i = 0; i < 64; i++) {
        ptrs[i] = tlsf_malloc_o1(&pool, (size_t)(64U + (i % 8) * 128U));
    }
    for (int i = 0; i < 64; i += 2) {
        tlsf_free_o1(&pool, ptrs[i]);
    }
    for (int i = 1; i < 64; i += 2) {
        tlsf_free_o1(&pool, ptrs[i]);
    }
    uint64_t t1 = qnx_monotonic_ns();

    printf("QnxPageSlab C Reference | alloc=%llu free=%llu coalesce=%llu max_steps=%u elapsed_ns=%llu\n",
           (unsigned long long)pool.alloc_count,
           (unsigned long long)pool.free_count,
           (unsigned long long)pool.coalesce_count,
           pool.max_lookup_steps,
           (unsigned long long)(t1 - t0));

    munmap(slab_mem, slab_bytes + page_size);
    if (shm_fd >= 0) {
        close(shm_fd);
#ifdef __QNXNTO__
        shm_unlink("/qnx_pageslab_ring");
#endif
    }
    return 0;
}
