import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';
import { summarizeHeartbeatIncident, replayHeartbeatFailures } from '../scripts/replay-heartbeat-failures.mjs';

const at = 1_796_542_888_949;
const failure = { kind: 'runtime_failure', code: 'RUNTIME_UNRESPONSIVE', atMs: at,
  heartbeatAgeMs: 30_209, supervisorTickDelayMs: 3.57,
  activity: { active: [{ owner: { operation: 'run_objective' } }, { owner: { operation: 'combat_recover' } }] },
  pending: [{ path: '/mcp', tool: 'cancel_foreground_action' }] };
const diagnostic = { kind: 'synchronous_diagnostic', atMs: at, available: true, active: [], incomplete: false };

test('replays a recorded 30-second silence even after the triggering heartbeat ages out of the ring', () => {
  const result = summarizeHeartbeatIncident([
    { kind: 'incident', version: 1, atMs: at + 1, trigger: 'runtime_unresponsive' },
    { kind: 'http_request', atMs: at - 17_362, path: '/health', tool: null },
    { kind: 'http_request', atMs: at - 2_353, path: '/health', tool: null },
    failure,
    diagnostic,
  ]);
  assert.deepEqual(result.timing, {
    heartbeatAgeMs: 30_209, supervisorTickDelayMs: 3.57, lastHeartbeatAt: new Date(at - 30_209).toISOString(),
    retainedHeartbeats: 0, requestsDuringGap: 2, observationResetsDuringGap: 0,
  });
  assert.deepEqual(result.activeOperations, ['run_objective', 'combat_recover']);
  assert.equal(result.synchronousEvidence, 'no-instrumented-operation-active');
  assert.equal(result.blame, undefined);
});

test('distinguishes a delayed supervisor and incomplete instrumentation from a child-stack witness', () => {
  const result = summarizeHeartbeatIncident([
    { kind: 'supervisor_observation_resumed', atMs: at - 1000 },
    { ...failure, heartbeatAgeMs: 23_245, supervisorTickDelayMs: 4_894.95, activity: null },
    { ...diagnostic, incomplete: true, active: [{ operation: 'navigation', phase: 'search_slice', stack: 'private' }] },
  ]);
  assert.equal(result.timing.supervisorTickDelayMs, 4_894.95);
  assert.equal(result.timing.observationResetsDuringGap, 1);
  assert.equal(result.synchronousEvidence, 'unavailable');
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('the archive scan deduplicates copied incidents, separates exits and checks Java shutdown evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-replay-heartbeats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = async (run, id, row) => {
    const path = join(root, run, 'bot', 'host-incidents', 'minecraft');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, `${id}.jsonl`), `${JSON.stringify(row)}\n`);
  };
  await artifact('863041cd3eb4', 'duplicate', failure);
  await artifact('nested/copy', 'duplicate', failure);
  await artifact('nested/64a8d1ea5070', 'drowned', { ...failure, atMs: at + 1000 });
  await artifact('nested/259d53c7e0ad', 'exit', { ...failure, code: 'RUNTIME_EXITED' });
  const saves = signal => '[07:41:30] [Server thread/INFO]: ' + signal + '\n';
  await writeFile(join(root, '863041cd3eb4', 'server.log'),
    '[07:41:26] [Server thread/INFO]: Acacia lost connection: Timed out\n' +
    saves('Stopping server') + saves('ThreadedAnvilChunkStorage: All dimensions are saved'));
  await writeFile(join(root, 'nested/64a8d1ea5070', 'server.log'), saves('Acacia drowned') + saves('Stopping server') +
    saves('ThreadedAnvilChunkStorage: All dimensions are saved'));
  for (const [run, health] of [['863041cd3eb4', 2.144], ['nested/64a8d1ea5070', 0]]) {
    const directory = join(root, run);
    const world = join(directory, 'server', 'world');
    await mkdir(join(world, 'playerdata'), { recursive: true });
    await writeFile(join(world, 'level.dat'), 'test-world-save-present');
    await writeFile(join(directory, 'run.json'), JSON.stringify({ hardcore: true, bot: 'Acacia',
      sourceCommit: 'a'.repeat(40), sourceDigest: 'b'.repeat(64), imageDigest: `sha256:${'c'.repeat(64)}` }));
    await writeFile(join(directory, 'result.json'), JSON.stringify({ state: 'incomplete' }));
    const player = nbt.comp({ DataVersion: nbt.int(4189), Dimension: nbt.string('minecraft:overworld'),
      playerGameType: nbt.int(0), Health: nbt.float(health),
      DeathTime: nbt.short(health ? 0 : 353) }, '');
    await writeFile(join(world, 'playerdata', '9dcafea4-0481-3971-aa9c-3719fb534ea6.dat'), gzipSync(nbt.writeUncompressed(player)));
  }
  const report = await replayHeartbeatFailures([root]);
  assert.deepEqual(report.counts, { heartbeatFailures: 2, runtimeExits: 1, duplicateArtifacts: 1 });
  assert.deepEqual(report.incidents.map(x => [x.runId, x.javaSaveConfirmed, x.javaDeathLogObserved]),
    [['863041cd3eb4', true, false], ['64a8d1ea5070', true, true]]);
  assert.deepEqual(report.incidents.map(x => [x.archivedRecovery, x.savedPlayerAlive, x.savedDeathConfirmed]),
    [['saved-world-candidate', true, false], ['hardcore-death', false, true]]);
  assert.equal(report.incidents[0].javaTimeoutAfterLastHeartbeatMs, 27_260);
  assert.ok(report.incidents.every(x => !JSON.stringify(x).includes('Acacia drowned')));
});
