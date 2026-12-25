import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { observedIncidents } from '../src/oncall-monitor.mjs';
import { dashboard } from '../src/server.mjs';

const trial = { campaign: 'dusk-1', release: 'a'.repeat(40), policy: 'dusk-v1' };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data));

async function fixture(t, budget = {}) {
  const root = await mkdtemp(join(tmpdir(), 'acacia-budget-'));
  const path = join(root, 'live-budget.json');
  const runs = [];
  const reviews = [];
  let app, origin;
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  write(path, { ...trial, limit: 1, deadline: new Date(Date.now() + 60_000).toISOString(), claims: [], ...budget });
  function save(id, slot, state, liveTrial) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    write(join(dir, 'run.json'), { id, slot, hardcore: true, liveTrial });
    write(join(dir, 'result.json'), { state, detail: state === 'stopped' ? 'Stopped by operator.' : state });
  }
  async function start(extra = {}) {
    await app?.close();
    app = await dashboard({
      host: '127.0.0.1', allowed: new Set(['127.0.0.1']), port: 0, root, agentDir: root,
      viewerPort: 3000, gamePort: 25566, hardcore: true, liveBudgetPath: path,
      verifyResume: async (_, run) => read(join(root, run.id, 'run.json')).liveTrial,
      reflect: async () => { reviews.push('review'); return {}; },
      startLocal({ id, slot, parent, hardcore, resume, liveTrial }) {
        const done = Promise.withResolvers();
        const run = { id, slot, parent, hardcore, resume, liveTrial, state: 'running', done: done.promise,
          reservation: liveTrial && read(path).claims.includes(id),
          finish(state) {
            save(id, slot, state, liveTrial);
            run.state = state;
            done.resolve();
          },
          async stop() { run.detail = 'Stopped by operator.'; run.finish('stopped'); },
        };
        runs.push(run);
        return run;
      }, ...extra,
    });
    origin = 'http://127.0.0.1:' + app.port;
  }
  return {
    root, path, runs, reviews, save, start,
    worlds: async () => (await fetch(origin + '/api/worlds')).json(),
    post: async (action, slot) => (await fetch(origin + '/api/' + action + '?slot=' + slot,
      { method: 'POST', headers: { origin } })).status,
  };
}

async function until(condition) {
  for (let n = 0; n < 300; n++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the dashboard transition.');
}

test('manual and automatic starts compete for the same durable reservations across a restart', async t => {
  const f = await fixture(t, { limit: 3 });
  await f.start();
  assert.equal(await f.post('start', 0), 202);
  assert.equal(await f.post('start', 1), 202);
  f.runs[0].finish('dead');
  f.runs[1].finish('dead');
  await until(() => f.runs.length >= 3);
  assert.equal(await f.post('start', 2), 409);
  assert.equal(f.runs.length, 3);
  assert.ok(f.runs.slice(0, 2).some(run => run.id === f.runs[2].parent));
  assert.deepEqual(read(f.path).claims, f.runs.map(run => run.id));
  for (const run of f.runs) {
    assert.equal(run.reservation, true);
    assert.deepEqual(run.liveTrial, trial);
  }
  f.runs[2].finish('dead');
  await f.start();
  const worlds = await f.worlds();
  assert.equal(await f.post('start', 2), 409);
  assert.ok(worlds.every(w => w.liveBudget.held && w.liveBudget.used === 3 && !('claims' in w.liveBudget)));
  assert.deepEqual(observedIncidents(worlds), []);
  assert.deepEqual(f.reviews, []);
  assert.equal(f.runs.length, 3);
});

test('capacity refusal consumes nothing and simultaneous manual starts can spend the last life only once', async t => {
  const f = await fixture(t);
  let available = 0;
  await f.start({ checkCapacity: true, capacityMonitorMs: 0,
    capacitySnapshot: () => ({ availableMemoryBytes: available, freeDiskBytes: available }) });
  assert.equal(await f.post('start', 0), 409);
  assert.deepEqual(read(f.path).claims, []);
  available = 100 * 1024 ** 3;
  assert.deepEqual((await Promise.all([0, 1, 2].map(i => f.post('start', i)))).sort(), [202, 409, 409]);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(read(f.path).claims, [f.runs[0].id]);
});

test('zero holds recovered deaths and lets the operator resume an earlier unrelated save', async t => {
  const f = await fixture(t, { limit: 0, release: undefined, policy: undefined });
  f.save('123456789abc', 0, 'dead');
  f.save('abcdef123456', 1, 'stopped');
  f.save('876543abcdef', 2, 'stopped', trial);
  await f.start();
  assert.deepEqual(observedIncidents(await f.worlds()), []);
  assert.equal(await f.post('start', 0), 409);
  assert.equal(await f.post('start', '0&mode=survival'), 409);
  assert.equal(await f.post('resume', 2), 409);
  assert.equal(await f.post('resume', 1), 202);
  assert.deepEqual(f.runs.map(run => [run.id, run.liveTrial]), [['abcdef123456', undefined]]);
  assert.deepEqual(read(f.path).claims, []);
  assert.deepEqual(f.reviews, []);
});

test('a claimed world can resume without extending the original deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t, { deadline: new Date(now + 100).toISOString() });
  await f.start();
  assert.equal(await f.post('start', 0), 202);
  assert.equal(await f.post('stop', 0), 202);
  await f.start();
  assert.equal(await f.post('resume', 0), 202);
  assert.equal(f.runs[1].id, f.runs[0].id);
  assert.deepEqual(f.runs[1].liveTrial, trial);
  now += 100;
  await until(() => f.runs[1].state === 'stopped');
  assert.equal(await f.post('resume', 0), 409);
  assert.equal((await f.worlds())[0].liveBudget.reason, 'expired');
  assert.deepEqual(read(f.path).claims, [f.runs[0].id]);
});

test('a pending capacity retry expires without reserving a life or triggering on-call', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t, { limit: 2, deadline: new Date(now + 100).toISOString() });
  let free = 100 * 1024 ** 3;
  await f.start({ checkCapacity: true, capacityMonitorMs: 0, capacityRetryMs: 60_000,
    capacitySnapshot: () => ({ availableMemoryBytes: free, freeDiskBytes: free }) });
  assert.equal(await f.post('start', 0), 202);
  free = 0;
  f.runs[0].finish('dead');
  await until(() => f.runs[0].detail?.startsWith('Waiting to restart.'));
  now += 100;
  free = 100 * 1024 ** 3;
  await until(() => f.runs[0].state === 'dead');
  assert.deepEqual(observedIncidents(await f.worlds()), []);
  assert.deepEqual(read(f.path).claims, [f.runs[0].id]);
  assert.deepEqual(f.reviews, []);
});

test('an operator stop while waiting for capacity survives reboot with the remaining claim unused', async t => {
  const f = await fixture(t, { limit: 2 });
  let free = 100 * 1024 ** 3;
  await f.start({ checkCapacity: true, capacityMonitorMs: 0,
    capacitySnapshot: () => ({ availableMemoryBytes: free, freeDiskBytes: free }) });
  assert.equal(await f.post('start', 0), 202);
  free = 0;
  f.runs[0].finish('dead');
  await until(() => f.runs[0].detail?.startsWith('Waiting to restart.'));
  assert.equal(await f.post('stop', 0), 202);
  assert.deepEqual(observedIncidents(await f.worlds()), []);
  await f.start();
  assert.deepEqual(observedIncidents(await f.worlds()), []);
  assert.deepEqual(read(f.path).claims, [f.runs[0].id]);
});

test('an intentional hold still reports a real incident in a live sibling', () => {
  const liveBudget = { held: true, reason: 'exhausted' };
  const worlds = [{ state: 'dead', liveBudget }, { state: 'idle', liveBudget },
    { state: 'incomplete', detail: 'Runtime failed.', liveBudget }];
  assert.deepEqual(observedIncidents(worlds).map(i => i.slot), [3]);
});

test('a failed launch spends its reservation even when no world directory was created', async t => {
  const f = await fixture(t);
  let claimed;
  await f.start({ startLocal: ({ id }) => { claimed = id; throw new Error('Launch failed.'); } });
  assert.equal(await f.post('start', 0), 409);
  assert.match(claimed, /^[a-f0-9]{12}$/);
  assert.deepEqual(read(f.path).claims, [claimed]);
  await f.start();
  assert.equal(await f.post('start', 1), 409);
  assert.deepEqual(f.runs, []);
});

test('an out-of-band replacement cannot reset a running campaign or get overwritten', async t => {
  const f = await fixture(t, { limit: 2 });
  await f.start();
  assert.equal(await f.post('start', 0), 202);
  const replacement = { ...read(f.path), campaign: 'another', claims: [] };
  write(f.path, replacement);
  assert.equal(await f.post('start', 1), 409);
  assert.equal((await f.worlds())[1].liveBudget.reason, 'invalid');
  assert.deepEqual(read(f.path), replacement);
  assert.equal(f.runs.length, 1);
});

test('a missing, corrupt, or wrongly pinned budget cannot start a fresh life', async t => {
  const f = await fixture(t);
  const original = read(f.path);
  await rm(f.path);
  for (const value of [undefined, '{', { ...original, policy: 'unknown' }, { ...original, release: 'HEAD' },
    { ...original, deadline: 'invalid' }, { ...original, limit: 3, claims: ['abcdef123456', 'abcdef123456'] }]) {
    if (value !== undefined) writeFileSync(f.path, typeof value === 'string' ? value : JSON.stringify(value));
    await f.start();
    assert.equal(await f.post('start', 0), 409);
    assert.equal((await f.worlds())[0].liveBudget.reason, 'invalid');
  }
  assert.deepEqual(f.runs, []);
});

test('a legacy world can use the remaining time without spending a new life or extending the clock', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(t, { limit: 0, deadline: new Date(now + 100).toISOString() });
  f.save('123456789abc', 0, 'stopped');
  await f.start();
  assert.equal(await f.post('resume', 0), 202);
  now += 100;
  await until(() => f.runs[0].state === 'stopped');
  assert.equal(await f.post('resume', 0), 409);
  assert.deepEqual(read(f.path).claims, []);
  assert.equal(f.runs[0].liveTrial, undefined);
});
