import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveHardcoreStage } from '../src/hardcore-stages.mjs';
import { missionTool } from '../src/mission.mjs';
import { harnessTools } from '../src/harness-tools.mjs';

function setup(items, dimension = 'the_nether') {
  const status = { observedAt: new Date().toISOString(), dimension, gameMode: 'survival',
    position: { x: 0, y: 64, z: 0, onGround: true }, vitals: { food: 20, health: 20 },
    hardcoreReadiness: { autoEdibleFood: 16 }, activity: { owner: 'idle', activeAction: null },
    inventory: { stacks: Object.entries(items).map(([name, count]) => ({ name, count })) } };
  const sample = () => resolveHardcoreStage({ status, foreground: { active: null, awaitingResult: null } });
  const calls = [], events = [];
  const tools = ['run_objective', 'collect_mob_drop', 'drop_item', 'wait_for_action', 'navigate'].map(label =>
    missionTool({ label, parameters: { properties: { items: {}, x: {}, z: {}, mob_name: {}, drop_name: {}, count: {} } }, execute: async (_id, args) => { calls.push([label, args]); return {}; } },
      { sample, stage: sample().stage, record: (name, data) => events.push([name, data]) }));
  const available = harnessTools(tools, {});
  const call = (label, args) => available.find(t => t.label === label).execute('id', args);
  const order = objective => call('run_objective', { objective });
  const skill = (skill, args) => call('use_skill', { skill, arguments: args, rationale: 'test' });
  return { sample, status, calls, events, call, order, skill };
}

test('six rods needs two more, rechecks before submission, and leaves rescue and pending work available', async () => {
  const s = setup({ blaze_rod: 6 });
  assert.equal(s.sample().handoff.focus, 'collect_rods');
  assert.equal(s.sample().handoff.rodTarget, 8);
  assert.equal((await s.order({ kind: 'stronghold' })).isError, true);
  assert.equal((await s.order({ kind: 'fortress_sortie', rods: 15 })).isError, true);
  await s.order({ kind: 'fortress_sortie', rods: 8 });
  s.status.inventory.stacks[0].count = 8;
  assert.equal((await s.order({ kind: 'fortress_sortie', rods: 8 })).isError, true);
  assert.equal((await s.skill('collect_mob_drop', { mob_name: 'blaze', drop_name: 'blaze_rod' })).isError, true);
  await s.skill('navigate', { x: 3, z: 1 });
  await s.call('wait_for_action', {});
  assert.deepEqual(s.calls.map(([label]) => label), ['run_objective', 'navigate', 'wait_for_action']);
  assert.equal(s.events.length, 4);
});

test('protect critical drops and constrain supply detours through both paths', async () => {
  const s = setup({ blaze_rod: 8, ender_eye: 4, ender_pearl: 9 }, 'overworld');
  assert.equal(s.sample().handoff.focus, 'collect_pearls');
  assert.equal(s.sample().handoff.pearlTarget, 11);
  const hunt = { mob_name: 'pig', drop_name: 'porkchop', count: 24 };
  await s.order({ kind: 'prepare', hunt });
  await s.skill('collect_mob_drop', hunt);
  await s.skill('drop_item', { items: [{ item_name: 'ender_pearl' }] });
  await s.order({ kind: 'pearls', pearls: 15 });
  assert.equal(s.calls.length, 0);
  await s.order({ kind: 'pearls', pearls: 11 });
  await s.skill('drop_item', { items: [{ item_name: 'dirt' }] });
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[0][1].objective.terrain_aware, true);
  await s.order({ kind: 'pearls', pearls: 11, terrain_aware: false });
  assert.equal(s.calls[2][1].objective.terrain_aware, false);
});

test('never act on stale progress, allow cancellation and recovery', async () => {
  const s = setup({ blaze_rod: 8 });
  s.status.observedAt = new Date(0).toISOString();
  assert.equal((await s.order({ kind: 'pearls' })).isError, true);
  await s.call('wait_for_action', {});
  await s.order({ kind: 'journey', waypoints: [{}] });
  assert.equal(s.calls.length, 2);
});
