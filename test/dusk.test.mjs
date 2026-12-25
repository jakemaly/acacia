import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planHunt } from '../src/dusk.mjs';
import { dispatchDusk } from '../src/dusk-dispatch.mjs';
import { offlinePlayerId } from '../src/world-save.mjs';
import { followAction } from '../src/action-wait.mjs';
import { createLocalRunLauncher } from '../src/versioned-run.mjs';
import { climb } from '../scripts/climb-dusk.mjs';
import { scenario } from '../scripts/dusk-trial.mjs';
import cases from '../scripts/dusk-cases.json' with { type: 'json' };

const trial = { campaign: 'pilot', policy: 'dusk-v1', release: 'a'.repeat(40) };
const order = cases[0].request;
const response = data => ({ structuredContent: { response: { format: 'json', data } } });
function status(extra = {}, items = {}) {
  const situation = {
    botId: 'Acacia', gameMode: 'survival', dimension: 'overworld', observedAt: new Date().toISOString(),
    activity: { owner: 'idle', activeAction: null }, clock: { timeOfDay: 10619 },
    position: { onGround: true, y: 67 }, vitals: { health: 20, food: 20 },
    inventory: { stacks: Object.entries({ ...cases[0].inventory, ...items }).map(([name, count]) => ({ name, count })) },
    hardcoreReadiness: { autoEdibleFood: 0 },
    nearby: { hostiles: [], mobs: [{ name: 'pig', age: 'adult', nearest: { distance: 21.3 } }] }, ...extra,
  };
  const payload = response({ result: { status: 'succeeded', situation }, survival: { dangers: [] } }).structuredContent;
  return { ...payload, foreground: { active: null, awaitingResult: null, storageError: null } };
}

test('only an idle, equipped, unthreatened dusk food order may change', () => {
  const choose = payload => planHunt('dusk-v1', order, payload);
  assert.equal(choose(status()).objective.hunt.count, 3);
  assert.equal(planHunt('dusk-v2', order, status()).objective.hunt.count, 1);
  assert.equal(planHunt('control', order, status()).objective.hunt.count, 24);
  assert.equal(choose(status({ clock: { timeOfDay: 12000 } })).hostLimitMs, 12100);
  for (const change of [{ clock: { timeOfDay: 8999 } }, { clock: { timeOfDay: 12542 } },
    { position: { y: 64, onGround: true, inWater: true } }, { observedAt: '1970-01-01' },
    { activity: { owner: 'hostile_reflex' } }, { dimension: 'the_nether' }, { vitals: { health: 12, food: 20 } },
    { vitals: { health: 20, food: 14 } }, { gameMode: 'spectator' }, { nearby: { hostiles: [{}] } },
    { hardcoreReadiness: { autoEdibleFood: 1 } }, { inventory: { stacks: [] } }]) assert.equal(choose(status(change)), undefined);
  for (const change of [{ active: {} }, { awaitingResult: {} }, { storageError: 'failure' }]) {
    assert.equal(choose({ ...status(), foreground: { ...status().foreground, ...change } }), undefined);
  }
  assert.equal(choose(status({}, { diamond: 1 })), undefined);
  assert.equal(planHunt('dusk-v1', { ...order, craft: {} }, status()), undefined);
  assert.equal(planHunt('dusk-v1', { kind: 'prepare', hunt: { mob_name: 'blaze', drop_name: 'blaze_rod', count: 12 } }, status()), undefined);
});

test('a host deadline cancels exactly the accepted handle then waits for its final receipt', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const calls = [];
  await followAction({ name: 'run_objective', args: {}, hostLimitMs: 2300, reviewForModel: false,
    call: async (name, args) => {
      calls.push([name, args.timeout_ms]);
      if (name === 'run_objective') {
        assert.ok(!('execution_timeout_ms' in args));
        return response({ state: 'accepted', actionId: 'A' });
      }
      assert.equal(args.action_id, 'A');
      now += args.timeout_ms ?? 0;
      return response({ state: name === 'cancel_foreground_action' ? 'cancellation_requested' : now > 2300 ? 'settled' : 'pending' });
    } });
  assert.deepEqual(calls, [['run_objective', undefined], ['wait_for_action', 2000], ['wait_for_action', 300],
    ['cancel_foreground_action', undefined], ['wait_for_action', 2000]]);
});

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dusk-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('partial inventory, surveyed ore and actual action IDs govern the sequence across recovery', async t => {
  const directory = await scratch(t);
  const events = [], actual = [], admitted = [], settled = [];
  const context = { trial, directory, objective: order, observe: async () => status(), record: (event, data) => events.push([event, data]),
    onAccepted: (data, objective) => admitted.push([data.actionId, objective]),
    onSettled: data => settled.push(data.actionId),
    async call(name, args) {
      if (name === 'view_status') return { structuredContent: status({}, actual.length === 1 ? { porkchop: 1 } : { cooked_porkchop: 1 }) };
      if (name === 'view_blocks') return response({ result: { blocks: { dimension: 'overworld', find: [
        { listed: [{ name: 'diamond_ore', x: 9, y: 8, z: 7, distance: 62 }] }] } } });
      if (name === 'run_objective') {
        assert.equal(actual.length, settled.length);
        actual.push(args.objective);
        return response({ state: 'accepted', actionId: String(actual.length) });
      }
      assert.equal(name, 'wait_for_action');
      return response({ state: 'settled', actionId: args.action_id, output: { result: { status: actual.length === 1 ? 'cancelled' : 'succeeded' } } });
    } };
  await dispatchDusk(context);
  assert.equal(actual[0].hunt.count, 3);
  assert.equal(actual[1].smelt.count, 1);
  assert.equal(actual[2].approach[0].x, 9);
  assert.deepEqual(admitted, actual.map((o, i) => [String(i + 1), o]));
  assert.deepEqual(settled, ['1', '2', '3']);
  assert.equal(events[0][0], 'dusk_order');
  assert.equal(JSON.parse(await readFile(join(directory, 'dusk-order.json'))).objective.hunt.count, 24);
  assert.ok((await dispatchDusk(context)).deferred);
  assert.equal(admitted.length, 3);
});

test('a prior Java diamond blocks the intervention and pending work never dispatches a sibling', async t => {
  const directory = await scratch(t);
  const awards = join(directory, 'server/world/advancements');
  await mkdir(awards, { recursive: true });
  const file = join(awards, offlinePlayerId('Acacia') + '.json');
  await writeFile(file, JSON.stringify({ 'minecraft:story/mine_diamond': { done: true } }));
  let calls = 0;
  const ctx = { trial, directory, objective: order, observe: async () => status(), record() {},
    call: async () => { calls++; return response({ state: 'refused', code: 'ACTION_BUSY' }); } };
  assert.equal(await dispatchDusk(ctx), undefined);
  assert.equal(calls, 0);
  await rm(file);
  const pending = await dispatchDusk(ctx);
  assert.equal(pending.steps[0].state, 'refused');
  assert.equal(calls, 1);
});

test('an unpinned build or one without policy support never receives trial work', async () => {
  for (const release of [undefined, { commit: 'b'.repeat(40) }, { commit: trial.release, path: '/tmp' }]) {
    const launch = createLocalRunLauncher({ root: '/tmp', select: async () => release, install() {},
      load: async () => ({ startRun() { assert.fail(); } }), start() { assert.fail(); } });
    await assert.rejects(launch({ hardcore: true, liveTrial: trial }).done, /live policy|Live trial release/);
  }
});

const measure = outcome => async (index, policy) => ({ id: cases[index].id, policy, seconds: 100, died: false,
  count: policy === 'control' ? cases[index].request.hunt.count : policy === 'dusk-v1' ? 3 : 1, ...outcome(index, policy) });

test('reloading the same timed-out pairs preserves the report when completion order changes', async () => {
  const attempt = measure((i, policy) => ({ pass: policy === 'dusk-v1' && i === 0, health: undefined, y: undefined }));
  const measured = await climb(async (i, policy) => {
    if (policy === 'control') await new Promise(resolve => setImmediate(resolve));
    return attempt(i, policy);
  });
  const stored = JSON.parse(JSON.stringify(measured));
  assert.deepEqual(await climb(attempt), stored);
});

test('selection needs a strict improvement in both partitions and can never retune on a holdout', async () => {
  const early = await climb(measure((i, p) => ({ pass: p !== 'control' && i === 0 })));
  assert.equal(early.decision, 'hold');
  assert.equal(early.train.length, 1);
  const pass = await climb(measure((i, p) => ({ pass: p === 'dusk-v2' && (i === 1 || i === 3) })));
  assert.equal(pass.decision, 'trial');
  assert.equal(pass.work, 13);
  assert.equal(pass.policy, 'dusk-v2');
  const reversal = await climb(measure((i, p) => ({ pass: i === 4 ? p === 'control' : p === 'dusk-v1' })));
  assert.equal(reversal.decision, 'hold');
  const death = await climb(measure((i, p) => ({ pass: i !== 4 && p !== 'control', died: i === 4 && p !== 'control' })));
  assert.equal(death.decision, 'hold');
  await assert.rejects(climb(async () => null), /Invalid trial receipt/);
  const unchanged = await climb(measure(() => ({ pass: true })));
  assert.equal(unchanged.decision, 'hold');
  assert.equal(unchanged.work, 9);
  for (const i of cases.keys()) {
    const { params: a, ...left } = scenario(i, 'control'), { params: b, ...right } = scenario(i, 'dusk-v1');
    assert.deepEqual(left, right);
    assert.deepEqual(a.request, b.request);
  }
});

test('the earned grant replays every pair and cannot be forged by editing summary fields', async () => {
  const { grant } = await import('../scripts/dusk-grant.mjs');
  const proof = await climb(measure((i, p) => ({ pass: i !== 2 && p === 'dusk-v1' })));
  const budget = await grant(proof, trial.release, 0);
  assert.equal(budget.limit, 1);
  assert.equal(budget.policy, 'dusk-v1');
  assert.equal(Date.parse(budget.deadline), 90 * 60 * 1000);
  await assert.rejects(grant({ ...proof, decision: 'hold' }, trial.release, 0));
  await assert.rejects(grant({ ...proof, evidence: proof.evidence.slice(1) }, trial.release, 0));
  await assert.rejects(grant({ ...proof, summary: { wins: 5 } }, trial.release, 0));
  await assert.rejects(grant({ ...proof, errors: 1 }, trial.release, 0));
});

test('trial accounting separates eligibility, actual use and an unrelated later diamond', async t => {
  const { finishDuskTrial } = await import('../src/dusk-dispatch.mjs');
  const directory = await scratch(t);
  const result = () => finishDuskTrial(directory, 'Acacia', trial);
  assert.equal((await result()).diamond, null);
  assert.equal((await result()).applied, false);
  const awards = join(directory, 'server/world/advancements');
  await mkdir(awards, { recursive: true });
  const file = join(awards, offlinePlayerId('Acacia') + '.json');
  const award = async time => writeFile(file, JSON.stringify({ 'minecraft:story/mine_diamond': { done: true, criteria: { diamond: time } } }));
  const plan = planHunt('dusk-v1', order, status());
  await writeFile(join(directory, 'dusk-result.json'), JSON.stringify({ ...trial, plan,
    started: Date.parse('2026-12-14T08:09:40Z'), finished: Date.parse('2026-12-14T08:11:30Z'),
    steps: [{ objective: plan.objective, id: 'accepted', state: 'settled' }, { objective: { kind: 'mine' }, status: 'succeeded' }] }));
  await award('2026-12-14 08:11:29 +0000');
  assert.equal((await result()).duringSequence, true);
  await award('2026-12-14 08:15:00 +0000');
  assert.equal((await result()).diamond, true);
  assert.equal((await result()).duringSequence, false);
});
