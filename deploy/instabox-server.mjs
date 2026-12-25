import { lstatSync, readFileSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { instaboxDiskBytes } from '../src/image-headroom.mjs';
import { reclaimDashboardMemory } from '../src/instabox-memory.mjs';
import { dashboard } from '../src/server.mjs';

const home = homedir();
const storage = process.env.ACACIA_VM_STORAGE ?? join(home, 'acacia-benchmark');
const budget = join(storage, 'runs', 'live-budget.json');
const gib = 1024 ** 3;

function snapshot() {
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]) * 1024;
  const free = path => { const disk = statfsSync(path); return disk.bavail * disk.bsize; };
  const rootFree = free('/'), storageFree = free(storage);
  return { availableMemoryBytes: available, freeDiskBytes: Math.min(rootFree, storageFree),
    limitingDisk: rootFree <= storageFree ? 'VM root' : 'run storage' };
}

const app = await dashboard({
  host: '127.0.0.1', port: 2718, viewerPort: 3000, gamePort: 25566,
  allowed: new Set(['127.0.0.1']), root: join(storage, 'runs'), agentDir: join(storage, 'private/pi'),
  jar: join(storage, 'private/server-cache/minecraft_server.1.21.4.jar'), hardcore: true, stagedHardcore: true,
  liveBudgetPath: process.env.ACACIA_LIVE_BUDGET ?? (lstatSync(budget, { throwIfNoEntry: false }) && budget),
  checkCapacity: true,
  compactServerHeap: true,
  capacitySnapshot: snapshot,
  reclaimMemory: reclaimDashboardMemory,
  capacityRequirements: (starting, running) => ({
    minimumMemory: (1.75 + 0.5 * starting) * gib,
    minimumDisk: instaboxDiskBytes(running + 1),
  }),
  diskReserveBytes: instaboxDiskBytes(0),
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close(); });
