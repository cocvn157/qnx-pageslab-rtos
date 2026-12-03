import { runStressBenchmark } from '../shared/pageSlabEngine';
import { RTOS_MEMORY_SCENARIOS, exportTelemetryJson } from '../shared/scenarios';

function main() {
  const benchReport = runStressBenchmark({
    seed: 20260800,
    poolSize: 65536,
    operations: 2000,
    cacheAligned: true,
    maxAllocSize: 4096,
  });

  const lidarScenario = RTOS_MEMORY_SCENARIOS[0];
  const alloc = lidarScenario.createAllocator();
  const shm = lidarScenario.createShm();
  const telemetry = JSON.parse(exportTelemetryJson(lidarScenario.id, alloc.getSnapshot(), shm));

  console.log(
    JSON.stringify(
      {
        tool: 'qnx-pageslab-cli-bench',
        targetOs: 'QNX Neutrino RTOS 8.0',
        stressBenchmark: benchReport,
        lidarScenarioSnapshot: telemetry.tlsfSummary,
      },
      null,
      2,
    ),
  );
}

main();
