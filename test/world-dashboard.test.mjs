import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readLocalBatchWin } from '../src/local-batch-win.mjs';
import { dashboard } from '../src/server.mjs';

test('the dashboard loads each local world slot independently', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-local-worlds-'));
  const ids = ['aabbccddeeff', '123456789abc', 'fedcba987654'];
  for (const [slot, id] of ids.entries()) {
    const directory = join(root, id);
    await mkdir(directory);
    await writeFile(join(directory, 'run.json'), JSON.stringify({ model: 'gpt-6-luna', ...(slot > 0 && { slot }) }));
    await writeFile(join(directory, 'result.json'), JSON.stringify({ state: 'stopped' }));
  }
  const app = await dashboard({ host: '127.0.0.1', port: 0, root, agentDir: root, viewerPort: 3000, gamePort: 25566,
    allowed: new Set(['127.0.0.1']) });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${app.port}`;
  const worlds = await (await fetch(`${origin}/api/worlds`)).json();
  assert.deepEqual(worlds.map(world => world.id), ids);
  assert.equal((await (await fetch(`${origin}/api/run?slot=2`)).json()).id, ids[2]);
  assert.equal((await fetch(`${origin}/api/run?slot=3`)).status, 400);
  assert.equal((await fetch(`${origin}/api/modal/start`, { method: 'POST', headers: { origin } })).status, 404);
});

test('dashboard recovery does not treat a finished Modal world as a local hardcore run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-modal-dashboard-recovery-'));
  const directory = join(root, '123456789abc');
  await mkdir(directory);
  await writeFile(join(directory, 'run.json'), JSON.stringify({ hardcore: true, modal: { runKey: 'a'.repeat(32) } }));
  await writeFile(join(directory, 'result.json'), JSON.stringify({ state: 'dead' }));
  let reviews = 0;
  const service = { async close() {}, status: () => ({ state: 'idle', slots: [] }) };
  const app = await dashboard({ host: '127.0.0.1', port: 0, root, agentDir: root, viewerPort: 3000, gamePort: 25565,
    allowed: new Set(['127.0.0.1']), modalService: service, reflect: async () => { reviews++; } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const status = await (await fetch(`http://127.0.0.1:${app.port}/api/run`)).json();
  assert.equal(status.state, 'idle');
  assert.equal(reviews, 0);
});

test('a verified win drains sibling handles, including pending runtime and death retries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-win-batch-'));
  const runs = [];
  let app;
  t.after(async () => { await app?.close(); await rm(root, { recursive: true, force: true }); });
  const options = {
    host: '127.0.0.1', port: 0, root, agentDir: root, viewerPort: 3000, gamePort: 25566,
    allowed: new Set(['127.0.0.1']),
    startLocal({ id, slot, hardcore, parent }) {
      mkdirSync(join(root, id));
      const done = Promise.withResolvers();
      let finished = false;
      const run = { id, slot, hardcore, parent, state: 'running', done: done.promise,
        finish(state) {
          finished = true;
          run.state = state;
          if (state === 'dead') run.death = { cause: 'fixture death' };
          done.resolve();
        },
        async stop() {
          if (finished) return done.promise;
          run.state = 'saving';
          await writeFile(join(root, `${id}.saved`), 'recording finalized and logs flushed');
          run.finish('stopped');
        },
      };
      runs.push(run);
      return run;
    },
    reflect: async ({ signal }) => {
      if (reviews === 0) {
        reviews++;
        return {};
      }
      reviews++;
      await delay(10_000, undefined, { signal });
    },
  };
  let reviews = 0;
  app = await dashboard(options);
  const request = (path, method = 'GET') => {
    const origin = `http://127.0.0.1:${app.port}`;
    return fetch(origin + path, { method, headers: { origin } });
  };
  async function until(condition) {
    for (let check = 0; check < 200; check++) {
      if (await condition()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for batch transition.');
  }

  for (let slot = 0; slot < 3; slot++) assert.equal((await request(`/api/start?mode=hardcore&slot=${slot}`, 'POST')).status, 202);
  runs[1].finish('dead');
  await until(() => runs.length === 4);
  assert.equal(runs[3].slot, 1);
  assert.equal(runs[3].parent, runs[1].id);
  runs[3].finish('dead');
  await until(() => reviews === 2);
  runs[2].state = 'incomplete';
  runs[0].finish('won');
  await until(async () => (await readLocalBatchWin(root))?.id === runs[0].id && runs[2].state === 'stopped' && runs[3].state === 'dead');
  assert.equal(runs.length, 4);
  assert.match(await readFile(join(root, `${runs[2].id}.saved`), 'utf8'), /recording finalized/);
  assert.equal((await request('/api/start?mode=hardcore&slot=1', 'POST')).status, 409);
  await app.close();
  app = await dashboard(options);
  assert.equal((await request('/api/start?mode=hardcore&slot=1', 'POST')).status, 409);
  assert.equal(runs.length, 4);
});
