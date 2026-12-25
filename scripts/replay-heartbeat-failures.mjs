import { globSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSavedPlayer } from '../src/dragon-proof.mjs';
import { savedJavaDeath, serverDeath } from '../src/server-death.mjs';

const dayMs = 24 * 60 * 60 * 1000;
const duration = value => Number.isFinite(value) && value >= 0 ? value : null;
const iso = value => Number.isFinite(value) ? new Date(value).toISOString() : null;

export function summarizeHeartbeatIncident(records) {
  const failure = records.findLast(row => row.kind === 'runtime_failure');
  if (!failure) return null;
  const diagnostic = records.findLast(row => row.kind === 'synchronous_diagnostic');
  const heartbeatAgeMs = duration(failure.heartbeatAgeMs);
  const lastHeartbeatAt = heartbeatAgeMs === null ? null : failure.atMs - heartbeatAgeMs;
  const between = (kind, check = () => true) => lastHeartbeatAt === null ? null : records.filter(row =>
    row.kind === kind && row.atMs > lastHeartbeatAt && row.atMs <= failure.atMs && check(row)).length;
  return {
    code: failure.code,
    at: iso(failure.atMs),
    timing: {
      heartbeatAgeMs,
      supervisorTickDelayMs: duration(failure.supervisorTickDelayMs),
      lastHeartbeatAt: iso(lastHeartbeatAt ?? NaN),
      retainedHeartbeats: records.filter(row => row.kind === 'heartbeat').length,
      requestsDuringGap: between('http_request', row => row.path === '/health' || row.path === '/mcp'),
      observationResetsDuringGap: between('supervisor_observation_resumed'),
    },
    activeOperations: [...new Set((failure.activity?.active ?? []).map(row => row.owner.operation))],
    pendingTools: [...new Set((failure.pending ?? []).map(row => row.tool).filter(Boolean))],
    synchronousEvidence: !diagnostic?.available || diagnostic.incomplete ? 'unavailable'
      : diagnostic.active?.length ? 'instrumented-operation-active' : 'no-instrumented-operation-active',
    instrumentedOperations: diagnostic?.available && !diagnostic.incomplete
      ? (diagnostic.active ?? []).map(({ operation, phase }) => ({ operation, phase })) : [],
  };
}

async function readOptional(path) {
  return readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
}

async function isFile(path) {
  return stat(path).then(value => value.isFile(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
}

function javaObservations(log, incident, botName) {
  const failureMs = Date.parse(incident.at);
  const messages = log.split('\n').flatMap(line => {
    const match = /^\[(\d{2}):(\d{2}):(\d{2})\] \[Server thread\/INFO\]: (.*)$/.exec(line);
    if (!match) return [];
    const [, hour, minute, second, message] = match;
    const localMs = (Number(hour) * 3600 + Number(minute) * 60 + Number(second)) * 1000;
    const diff = (localMs - failureMs % dayMs + dayMs * 1.5) % dayMs - dayMs / 2;
    return diff >= -90_000 && diff <= 300_000 ? [{ line, message, diff }] : [];
  });
  const timeout = messages.find(({ message, diff }) => diff <= 5_000 && message === `${botName} lost connection: Timed out`);
  const heartbeatAge = incident.timing.heartbeatAgeMs;
  const stopping = messages.findIndex(({ message, diff }) => diff >= -1_000 && message === 'Stopping server');
  return {
    javaSaveConfirmed: stopping >= 0 && messages.slice(stopping + 1).some(({ message }) => message === 'ThreadedAnvilChunkStorage: All dimensions are saved'),
    javaDeathLogObserved: Boolean(serverDeath(messages.filter(({ diff }) => diff <= 5_000).map(({ line }) => line).join('\n'), botName)),
    javaTimeoutObserved: Boolean(timeout),
    javaTimeoutAfterLastHeartbeatMs: timeout && heartbeatAge !== null ? Math.round(timeout.diff + heartbeatAge) : null,
  };
}

async function readRunEvidence(directory, archive, incident) {
  const [manifestText, resultText, log, worldFile] = await Promise.all([
    readOptional(join(directory, 'run.json')), readOptional(join(directory, 'result.json')),
    readOptional(join(directory, 'server.log')), isFile(join(directory, 'server/world/level.dat')),
  ]);
  const manifest = manifestText ? JSON.parse(manifestText) : {};
  const result = resultText ? JSON.parse(resultText) : {};
  const bot = manifest.bot ?? 'Acacia';
  const java = javaObservations(log, incident, bot);
  const player = await readSavedPlayer(directory, bot).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const savedPlayerAlive = player?.mode === 'survival' && player.health > 0 && player.health <= 20;
  const savedDeath = manifest.hardcore ? await savedJavaDeath(directory, bot, incident.at) : null;
  const pinnedRuntime = /^[a-f0-9]{40}$/.test(manifest.sourceCommit ?? '') &&
    /^[a-f0-9]{64}$/.test(manifest.sourceDigest ?? '') && /^sha256:[a-f0-9]{64}$/.test(manifest.imageDigest ?? '');
  const exactSourceCached = pinnedRuntime && await isFile(join(archive, 'modal-releases', 'trees', manifest.sourceDigest, 'src/run.mjs'));
  let archivedRecovery = 'needs-evidence';
  if (!manifest.hardcore || manifest.lab || manifest.modal || !['incomplete', 'dead'].includes(result.state)) archivedRecovery = 'outside-local-recovery';
  else if (result.death || savedDeath) archivedRecovery = 'hardcore-death';
  else if (java.javaSaveConfirmed && worldFile && savedPlayerAlive) archivedRecovery = pinnedRuntime ? 'saved-world-candidate' : 'runtime-unpinned';
  return { ...java, worldFile, pinnedRuntime, exactSourceCached, archivedRecovery, savedPlayerAlive,
    savedPlayerHealth: player?.health ?? null, savedDeathConfirmed: Boolean(savedDeath), sourceCommit: manifest.sourceCommit ?? null };
}

export async function replayHeartbeatFailures(roots) {
  const seen = new Set();
  const incidents = [];
  const counts = { heartbeatFailures: 0, runtimeExits: 0, duplicateArtifacts: 0 };
  for (const root of roots) {
    const files = globSync('**/bot/host-incidents/minecraft/*.jsonl', { cwd: root,
      exclude: ['**/.git', '**/node_modules', '**/server', '**/recording', '**/modal-releases'] }).sort();
    for (const file of files) {
      const incidentId = basename(file, '.jsonl');
      if (seen.has(incidentId)) { counts.duplicateArtifacts++; continue; }
      seen.add(incidentId);
      const contents = await readFile(join(root, file), 'utf8');
      const incident = summarizeHeartbeatIncident(contents.trim().split('\n').map(line => JSON.parse(line)));
      if (incident?.code === 'RUNTIME_EXITED') counts.runtimeExits++;
      if (incident?.code !== 'RUNTIME_UNRESPONSIVE') continue;
      counts.heartbeatFailures++;
      const directory = resolve(root, file, '../../../..');
      incidents.push({ incidentId, runId: basename(directory), ...incident, ...await readRunEvidence(directory, root, incident) });
    }
  }
  incidents.sort((left, right) => left.at.localeCompare(right.at));
  return { counts, incidents };
}

if (import.meta.main) {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const roots = process.argv.slice(2);
  console.log(JSON.stringify(await replayHeartbeatFailures(roots.length ? roots : [
    process.env.MINECRAFT_RUNS ?? join(homedir(), '.local/share/mine-ai'), join(repo, 'runs'),
  ]), null, 2));
}
