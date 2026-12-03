import {
  TlsfAllocator,
  createShmRegion,
  type PageSizeBytes,
  type ShmBackingType,
  type ShmRegion,
  type TlsfSnapshot,
} from './pageSlabEngine';

export type ScenarioId =
  | 'lidar-zerocopy-ring'
  | 'imu-dma-contiguous'
  | 'smp-false-sharing-storm'
  | 'oom-slab-backpressure';

export interface RtosMemoryScenario {
  id: ScenarioId;
  name: string;
  subtitle: string;
  poolSize: number;
  baseAddress: number;
  shmConfig: {
    regionId: string;
    shmName: string;
    backingType: ShmBackingType;
    pageSize: PageSizeBytes;
    pageCount: number;
    physContiguous: boolean;
    guardPagesEnabled: boolean;
  };
  createAllocator: () => TlsfAllocator;
  createShm: () => ShmRegion;
}

export const RTOS_MEMORY_SCENARIOS: RtosMemoryScenario[] = [
  {
    id: 'lidar-zerocopy-ring',
    name: 'LiDAR Point-Cloud Zero-Copy Ring',
    subtitle: '64 KiB TLSF slab pool + 64KB SHMCTL_ANON multi-process ring with guard page',
    poolSize: 16384,
    baseAddress: 0x80400000,
    shmConfig: {
      regionId: 'shm_lidar_0',
      shmName: '/qnx_lidar_ring',
      backingType: 'SHMCTL_ANON',
      pageSize: 65536,
      pageCount: 4,
      physContiguous: true,
      guardPagesEnabled: true,
    },
    createAllocator: () => {
      const a = new TlsfAllocator(16384, 0x80400000);
      a.alloc(1024, { tag: 'ring_hdr_c0', ownerPid: 1012, coreId: 0, cacheAligned: true });
      const pkt1 = a.alloc(2048, { tag: 'scan_pkt_0', ownerPid: 1012, coreId: 0, cacheAligned: true });
      a.alloc(4096, { tag: 'voxel_grid', ownerPid: 1044, coreId: 1, cacheAligned: true });
      const tmp = a.alloc(512, { tag: 'scratch_kf', ownerPid: 1044, coreId: 1, cacheAligned: true });
      a.alloc(1536, { tag: 'slam_pose', ownerPid: 1088, coreId: 2, cacheAligned: true });
      if (tmp.blockId !== null) a.free(tmp.blockId);
      if (pkt1.blockId !== null) a.free(pkt1.blockId);
      a.alloc(768, { tag: 'imu_sync', ownerPid: 1088, coreId: 2, cacheAligned: true });
      return a;
    },
    createShm: () =>
      createShmRegion({
        regionId: 'shm_lidar_0',
        shmName: '/qnx_lidar_ring',
        backingType: 'SHMCTL_ANON',
        pageSize: 65536,
        pageCount: 4,
        physContiguous: true,
        guardPagesEnabled: true,
        physBase: 0x42000000,
        mappings: [
          {
            pid: 1012,
            procName: 'devc-lidar',
            coreId: 0,
            virtBase: 0x7f100000,
            prot: 'PROT_READ | PROT_WRITE',
            cachePolicy: 'WB',
            tlbShootdowns: 0,
          },
          {
            pid: 1044,
            procName: 'perception-node',
            coreId: 1,
            virtBase: 0x7a400000,
            prot: 'PROT_READ',
            cachePolicy: 'WB',
            tlbShootdowns: 0,
          },
          {
            pid: 1088,
            procName: 'planner-aeb',
            coreId: 2,
            virtBase: 0x7c800000,
            prot: 'PROT_READ',
            cachePolicy: 'WB',
            tlbShootdowns: 0,
          },
        ],
      }),
  },
  {
    id: 'imu-dma-contiguous',
    name: 'IMU Scatter vs Contiguous DMA Check',
    subtitle: '4KB paged SHM demonstrating single-descriptor DMA boundary fault vs MAP_PHYS',
    poolSize: 16384,
    baseAddress: 0x80800000,
    shmConfig: {
      regionId: 'shm_imu_dma',
      shmName: '/qnx_imu_dma_buf',
      backingType: 'TYPED_MEM_DMA',
      pageSize: 4096,
      pageCount: 6,
      physContiguous: false,
      guardPagesEnabled: true,
    },
    createAllocator: () => {
      const a = new TlsfAllocator(16384, 0x80800000);
      a.alloc(512, { tag: 'dma_desc_ring', ownerPid: 2010, coreId: 0, cacheAligned: true });
      a.alloc(4096, { tag: 'spi_rx_frame', ownerPid: 2010, coreId: 0, cacheAligned: true });
      a.alloc(2048, { tag: 'kalman_cov', ownerPid: 2022, coreId: 3, cacheAligned: true });
      return a;
    },
    createShm: () =>
      createShmRegion({
        regionId: 'shm_imu_dma',
        shmName: '/qnx_imu_dma_buf',
        backingType: 'TYPED_MEM_DMA',
        pageSize: 4096,
        pageCount: 6,
        physContiguous: false,
        guardPagesEnabled: true,
        physBase: 0x51000000,
        mappings: [
          {
            pid: 2010,
            procName: 'spi-imu-drv',
            coreId: 0,
            virtBase: 0x60200000,
            prot: 'PROT_READ | PROT_WRITE',
            cachePolicy: 'NC_DMA',
            tlbShootdowns: 0,
          },
          {
            pid: 2022,
            procName: 'ekf-fusion',
            coreId: 3,
            virtBase: 0x61900000,
            prot: 'PROT_READ',
            cachePolicy: 'WB',
            tlbShootdowns: 0,
          },
        ],
      }),
  },
  {
    id: 'smp-false-sharing-storm',
    name: 'SMP 64B Cache-Line False-Sharing Storm',
    subtitle: 'Unaligned 16B/32B allocations across Core 0..3 colliding on 64B cache lines',
    poolSize: 8192,
    baseAddress: 0x80a00000,
    shmConfig: {
      regionId: 'shm_telemetry',
      shmName: '/qnx_smp_counters',
      backingType: 'SHMCTL_ANON',
      pageSize: 4096,
      pageCount: 2,
      physContiguous: true,
      guardPagesEnabled: true,
    },
    createAllocator: () => {
      const a = new TlsfAllocator(8192, 0x80a00000);
      a.alloc(24, { tag: 'cnt_core0', ownerPid: 3001, coreId: 0, cacheAligned: false });
      a.alloc(24, { tag: 'cnt_core1', ownerPid: 3002, coreId: 1, cacheAligned: false });
      a.alloc(32, { tag: 'cnt_core2', ownerPid: 3003, coreId: 2, cacheAligned: false });
      a.alloc(16, { tag: 'cnt_core3', ownerPid: 3004, coreId: 3, cacheAligned: false });
      a.alloc(1024, { tag: 'ring_tail', ownerPid: 3001, coreId: 0, cacheAligned: true });
      return a;
    },
    createShm: () =>
      createShmRegion({
        regionId: 'shm_telemetry',
        shmName: '/qnx_smp_counters',
        backingType: 'SHMCTL_ANON',
        pageSize: 4096,
        pageCount: 2,
        physContiguous: true,
        guardPagesEnabled: true,
        physBase: 0x48000000,
        mappings: [
          {
            pid: 3001,
            procName: 'telemetry-c0',
            coreId: 0,
            virtBase: 0x72000000,
            prot: 'PROT_READ | PROT_WRITE',
            cachePolicy: 'WB',
            tlbShootdowns: 2,
          },
          {
            pid: 3002,
            procName: 'telemetry-c1',
            coreId: 1,
            virtBase: 0x73000000,
            prot: 'PROT_READ | PROT_WRITE',
            cachePolicy: 'WB',
            tlbShootdowns: 2,
          },
        ],
      }),
  },
  {
    id: 'oom-slab-backpressure',
    name: 'OOM Backpressure & Coalesce Recovery',
    subtitle: 'Fragmented 8 KiB heap hitting OOM backpressure then recovering via boundary coalesce',
    poolSize: 8192,
    baseAddress: 0x80c00000,
    shmConfig: {
      regionId: 'shm_huge_2m',
      shmName: '/qnx_vision_2m_slab',
      backingType: 'SHM_PHYS_CONTIG',
      pageSize: 2097152,
      pageCount: 2,
      physContiguous: true,
      guardPagesEnabled: true,
    },
    createAllocator: () => {
      const a = new TlsfAllocator(8192, 0x80c00000);
      const b1 = a.alloc(1536, { tag: 'frame_a', ownerPid: 4010, coreId: 0, cacheAligned: true });
      a.alloc(1536, { tag: 'frame_b', ownerPid: 4010, coreId: 0, cacheAligned: true });
      const b3 = a.alloc(1536, { tag: 'frame_c', ownerPid: 4011, coreId: 1, cacheAligned: true });
      a.alloc(1536, { tag: 'frame_d', ownerPid: 4011, coreId: 1, cacheAligned: true });
      if (b1.blockId !== null) a.free(b1.blockId);
      if (b3.blockId !== null) a.free(b3.blockId);
      // Trigger OOM backpressure with a 3072B request when largest contiguous free is 2048B
      a.alloc(3072, { tag: 'oversized_dma', ownerPid: 4010, coreId: 0, cacheAligned: true });
      return a;
    },
    createShm: () =>
      createShmRegion({
        regionId: 'shm_huge_2m',
        shmName: '/qnx_vision_2m_slab',
        backingType: 'SHM_PHYS_CONTIG',
        pageSize: 2097152,
        pageCount: 2,
        physContiguous: true,
        guardPagesEnabled: true,
        physBase: 0x60000000,
        mappings: [
          {
            pid: 4010,
            procName: 'cam-isp-qnx',
            coreId: 0,
            virtBase: 0x80000000,
            prot: 'PROT_READ | PROT_WRITE',
            cachePolicy: 'NC_DMA',
            tlbShootdowns: 0,
          },
          {
            pid: 4011,
            procName: 'nn-infer-qnx',
            coreId: 1,
            virtBase: 0x84000000,
            prot: 'PROT_READ',
            cachePolicy: 'WB',
            tlbShootdowns: 0,
          },
        ],
      }),
  },
];

export function getScenarioById(id: ScenarioId): RtosMemoryScenario {
  return RTOS_MEMORY_SCENARIOS.find((s) => s.id === id) ?? RTOS_MEMORY_SCENARIOS[0];
}

export function exportTelemetryJson(
  scenarioId: ScenarioId,
  tlsf: TlsfSnapshot,
  shm: ShmRegion,
): string {
  return JSON.stringify(
    {
      schema: 'qnx-pageslab.telemetry.v1',
      targetOs: 'QNX Neutrino RTOS 8.0',
      scenarioId,
      tlsfSummary: {
        poolSize: tlsf.poolSize,
        baseAddress: `0x${tlsf.baseAddress.toString(16)}`,
        flBitmapHex: `0x${tlsf.flBitmap.toString(16)}`,
        totalAllocatedBytes: tlsf.totalAllocatedBytes,
        totalFreeBytes: tlsf.totalFreeBytes,
        largestFreeBlockBytes: tlsf.largestFreeBlockBytes,
        externalFragmentationPct: tlsf.externalFragmentationPct,
        maxLookupSteps: tlsf.maxLookupSteps,
        maxWcetCycles: tlsf.maxWcetCycles,
        allocCount: tlsf.allocCount,
        freeCount: tlsf.freeCount,
        splitCount: tlsf.splitCount,
        coalesceCount: tlsf.coalesceCount,
        oomCount: tlsf.oomCount,
        falseSharingHazards: tlsf.falseSharingHazards,
      },
      shmSummary: {
        shmName: shm.shmName,
        backingType: shm.backingType,
        pageSize: shm.pageSize,
        sizeBytes: shm.sizeBytes,
        physContiguous: shm.physContiguous,
        guardPagesEnabled: shm.guardPagesEnabled,
        physFrames: shm.physFrames,
        mappings: shm.mappings,
        totalShootdownLatencyNs: shm.totalShootdownLatencyNs,
      },
    },
    null,
    2,
  );
}
