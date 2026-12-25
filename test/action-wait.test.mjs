import assert from 'node:assert/strict';
import { test } from 'node:test';
import { followAction } from '../src/action-wait.mjs';

const actionId = '1234-abcd';
const reply = (state, fields = {}) => ({
  content: [], structuredContent: { response: { format: 'json', data: { actionId, state, ...fields } } },
});
const sample = (checkpoint = {}, state = 'running') => reply('pending', {
  progress: { progress: { state }, request: { evidence: { checkpoint } } },
});
const settled = reply('settled', { output: { action: 'navigate', result: { status: 'succeeded' } } });

async function follow(t, responses, { name = 'navigate', executionLimit, pollMs = 5000, reviewForModel } = {}) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const calls = [];
  const events = [];
  const result = await followAction({
    name, args: { submission_id: 'stable' }, executionLimit, pollMs, reviewForModel,
    async call(tool, args) {
      calls.push({ tool, ...args });
      if (tool === name) return reply('accepted');
      assert.equal(args.action_id, actionId);
      if (tool === 'cancel_foreground_action') return reply('cancellation_requested');
      assert.ok(responses.length, 'unexpected extra wait');
      if (args.response_format === 'markdown') assert.equal(args.timeout_ms, 0);
      now += args.timeout_ms;
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    onProgress: progress => events.push(progress),
    isTransportFailure: error => error.message === 'fixture stream disconnected',
  });
  return { result, calls, events };
}

test('an action can outlast a two-minute observation limit without involving the model', async t => {
  const reports = Array.from({ length: 32 }, (_, i) => sample({ furnaceOutput: Math.floor(i / 2), requested: 16 }));
  const { result, calls, events } = await follow(t, [...reports, settled, settled], { name: 'smelt_item' });
  assert.equal(result, settled);
  assert.equal(calls[0].submission_id, 'stable');
  assert.equal(calls.length, 35);
  assert.equal(events.length, 32);
  assert.equal(events.at(-1).furnaceOutput, 15);
});

test('recovery and missing telemetry keep the same action until its partial or final result', async t => {
  const unavailable = { ...reply('refused', { code: 'PROGRESS_UNAVAILABLE' }), isError: true };
  const recovering = sample({}, 'suspended');
  recovering.structuredContent.response.data.vitalsDuringWait = { healthBefore: 20, healthAfter: 13 };
  const { result, events } = await follow(t, [
    unavailable, recovering, sample({ remainingDistance: 20 }, 'resuming'), settled, settled,
  ]);
  assert.equal(result, settled);
  assert.deepEqual(events.map(event => event.state), ['suspended', 'resuming']);
});

test('critical damage returns the live handle for an immediate decision without cancelling it', async t => {
  const danger = sample({}, 'suspended');
  danger.structuredContent.response.data.vitalsDuringWait = { healthBefore: 11, healthAfter: 7 };
  const { result, calls } = await follow(t, [danger]);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Critical health: 7\/20/);
  assert.match(result.content[0].text, /1234-abcd/);
  assert.match(result.content[0].text, /cancel_foreground_action/);
  assert.match(result.content[0].text, /Waiting alone keeps it active/);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('critical health at the first observation is surfaced even when the damage occurred before polling', async t => {
  const danger = sample({}, 'running');
  danger.structuredContent.response.data.vitalsDuringWait = { healthBefore: 8, healthAfter: 8 };
  const { result, calls } = await follow(t, [danger]);
  assert.equal(result.structuredContent.handoff.healthCritical, true);
  assert.match(result.content[0].text, /8\/20/);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('damage below the engagement threshold surfaces the current survival response', async t => {
  const danger = sample({}, 'suspended');
  danger.structuredContent.response.data.vitalsDuringWait = { healthBefore: 14, healthAfter: 11 };
  danger.structuredContent.response.data.survival = {
    summary: 'responding', owner: { current: 'hostile_reflex' },
    response: { kind: 'evade', phase: 'withdrawing' },
    dangers: [{ reflex: 'hostile_reflex', unresolved: true, stale: false }],
  };
  const { result } = await follow(t, [danger]);
  assert.match(result.content[0].text, /11\/20/);
  assert.match(result.content[0].text, /evade.*withdrawing/i);
  assert.match(result.content[0].text, /hostile/i);
  assert.equal(result.structuredContent.handoff.reasonCode, 'wounded');
});

test('a prolonged suspension is surfaced without automatically cancelling the action', async t => {
  const reports = Array.from({ length: 7 }, () => sample({}, 'suspended'));
  const { result, calls } = await follow(t, reports);
  assert.equal(result.structuredContent.handoff.reasonCode, 'suspended');
  assert.match(result.content[0].text, /suspended/i);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('pacing without making further route progress returns the same live handle', async t => {
  const reports = [20, 17, 18, 17, 18, 17, 18, 17].map(remainingDistance => sample({ remainingDistance }));
  const { result, calls } = await follow(t, reports);
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
  assert.match(result.content[0].text, /30 seconds/);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('a tool-only fixture continues observing its exact action through the model review interval', async t => {
  const reports = Array(10).fill(sample({ remainingDistance: 20 }));
  const { result, calls } = await follow(t, [...reports, settled], { reviewForModel: false });
  assert.equal(result, settled);
  assert.equal(calls.at(-1).action_id, actionId);
  assert.equal(calls.at(-1).response_format, 'json');
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('steady progress and an observed hostile recovery keep the objective running', async t => {
  const reports = [50, 47, 40, 38, 31, 24, 22, 20].map(remainingDistance => sample({ remainingDistance }));
  reports.splice(5, 0, ...Array.from({ length: 4 }, () => sample({ remainingDistance: 35 }, 'suspended')));
  const { result } = await follow(t, [...reports, settled, settled]);
  assert.equal(result, settled);
});

test('brief interrupted attempts cannot reset the route no-progress clock', async t => {
  const reports = Array.from({ length: 7 }, (_, index) => sample({ remainingDistance: 20 }, index % 2 ? 'suspended' : 'running'));
  const { result, calls } = await follow(t, reports);
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
  assert.equal(calls.filter(call => call.tool === 'cancel_foreground_action').length, 0);
});

test('frontier exploration can continue while the host has no supported measure of its progress', async t => {
  const reports = Array.from({ length: 9 }, () => sample({ step: 6, completed: 2, childAction: 'explore_frontier',
    childCheckpoint: { phase: 'exploring', expandedChunks: 0, requested: 3 } }));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});

test('a measurable waypoint inside an objective still reports a real stall', async t => {
  const reports = Array.from({ length: 7 }, () => sample({ step: 1, completed: 0, childAction: 'navigate',
    childCheckpoint: { remainingDistance: 28 } }));
  const { result } = await follow(t, reports, { name: 'run_objective' });
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
});

test('a hunt waiting for a spawn is not treated as a stalled engagement', async t => {
  const reports = Array.from({ length: 12 }, () => sample({ phase: 'observing', gained: 0, targetDeathsObserved: 0 }));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'collect_mob_drop' });
  assert.equal(result, settled);
});

test('an armed dragon bed waits through the review interval without asking the model to intervene', async t => {
  const waiting = sample({ step: 3, completed: 2, childAction: 'dragon_bed', childCheckpoint: { state: 'perch_window' } });
  const { result, events } = await follow(t, [...Array(14).fill(waiting), settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
  assert.equal(events.length, 14);
  assert.ok(events.every(event => event.childAction === 'dragon_bed'));
});

test('a bounded hunt can advance to the return route without counting an unsuccessful hunt as complete', async t => {
  const hunt = sample({ step: 2, completed: 1, childAction: 'collect_mob_drop',
    childCheckpoint: { phase: 'pursuing', gained: 0 } });
  const retreat = [12, 8, 4].map(remainingDistance => sample({ step: 3, completed: 1, childAction: 'navigate',
    childCheckpoint: { remainingDistance } }));
  const { result, events } = await follow(t, [...Array(6).fill(hunt), ...retreat, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
  assert.equal(events.at(-1).step, 3);
  assert.equal(events.at(-1).completed, 1);
});

function miningPoll({ tool = 'pickaxe', suspendedMs = 0, distance, reflexDistance = 0 } = {}) {
  const mining = sample({ step: 1, completed: 0, childAction: 'collect_block',
    childCheckpoint: { broken: 0, gained: 0, requested: 8 } });
  const { data } = mining.structuredContent.response;
  Object.assign(data.progress.progress, { distanceFromStartBlocks: distance, reflexDistanceBlocks: reflexDistance,
    movementCoverage: { complete: true } });
  data.duringWait = { suspendedMs, distanceTravelledBlocks: 5, toolChanges: tool ? [{
    class: tool, reason: 'durability_used', before: { slot: 42, durabilityLeft: 229 }, now: { slot: 42, durabilityLeft: 225 },
  }] : [] };
  return mining;
}

test('excavating toward buried ore keeps the mining objective active before the first pickup', async t => {
  const reports = Array.from({ length: 12 }, () => miningPoll());
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});

test('shield wear and intervals claimed by reflexes cannot conceal a stalled mining objective', async t => {
  const reports = Array.from({ length: 7 }, (_, index) => index % 2 ? miningPoll({ tool: 'shield' }) : miningPoll({ suspendedMs: 100 }));
  const { result } = await follow(t, reports, { name: 'run_objective' });
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
});

test('travelling beyond previous ground keeps a mining approach active before the first break', async t => {
  const reports = [2, 7, 12, 17, 17, 22, 33, 36].map(distance => miningPoll({ tool: null, distance }));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});

test('pacing and reflex travel do not renew the mining approach review window', async t => {
  const reports = [2, 7, 2, 7, 9, 9, 7, 9].map((distance, index) => miningPoll({ tool: null, distance,
    reflexDistance: index >= 4 ? 2 : 0 }));
  const { result } = await follow(t, reports, { name: 'run_objective' });
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
});

function huntPoll(distance, { target = 2019, travel = 5, suspendedMs = 0 } = {}) {
  const hunt = sample({ step: 1, completed: 0, childAction: 'collect_mob_drop',
    childCheckpoint: { phase: 'collecting', selectedTargetId: target, selectedTargetDistance: distance,
      gained: 6, targetDeathsObserved: 4 } });
  const { data } = hunt.structuredContent.response;
  data.progress.progress.movementCoverage = { complete: true };
  data.duringWait = { distanceTravelledBlocks: travel, reflexDistanceBlocks: 0, suspendedMs };
  return hunt;
}

test('deliberate pursuit of a live quarry keeps the hunt active between kills', async t => {
  const reports = [62, 56, 50, 44, 45, 35, 30, 26].map(distance => huntPoll(distance));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});

test('switching quarry, stationary bot intervals, and reflex movement do not count as pursuit', async t => {
  const reports = [huntPoll(40), huntPoll(35, { target: 2020 }), huntPoll(25),
    huntPoll(22, { travel: 0 }), huntPoll(18, { suspendedMs: 100 }), huntPoll(17), huntPoll(18)];
  const { result } = await follow(t, reports, { name: 'run_objective' });
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
});

test('the runtime settles its advertised execution deadline and supplies the final reason', async t => {
  const timedOut = reply('settled', {
    output: { action: 'navigate', result: { status: 'cancelled', error: '[ACTION_EXECUTION_TIMEOUT]' } },
  });
  timedOut.isError = true;
  const { result, calls } = await follow(t, [sample(), timedOut, timedOut], { executionLimit: 5000 });
  assert.equal(result, timedOut);
  assert.equal(calls[0].execution_timeout_ms, 5000);
  assert.ok(calls.slice(1).every(call => call.tool === 'wait_for_action'));
});

test('older runtimes get a single targeted cancellation and the final receipt after expiry', async t => {
  const { result, calls } = await follow(t, [...Array.from({ length: 15 }, () => sample()), settled, settled], {
    pollMs: 60_000,
  });
  assert.equal(result, settled);
  assert.equal(calls[0].execution_timeout_ms, undefined);
  const cancellation = calls.filter(call => call.tool === 'cancel_foreground_action');
  assert.equal(cancellation.length, 1);
  assert.equal(cancellation[0].action_id, actionId);
  assert.equal(calls.at(-1).response_format, 'markdown');
});

test('a lost receipt formatting response preserves the settled typed result', async t => {
  const { result } = await follow(t, [settled, new Error('fixture stream disconnected')]);
  assert.equal(result, settled);
});

test('a failed reconnect during a poll preserves the known action handle', async t => {
  const { result } = await follow(t, [new Error('fixture stream disconnected')]);
  assert.match(result.content[0].text, /1234-abcd/);
  assert.match(result.content[0].text, /lost connection/i);
});

function umbrellaPoll(phase, attacks = 0, killsObserved = 0) {
  return sample({ step: 1, completed: 0, childAction: 'hunt_endermen_under_umbrella',
    childCheckpoint: { phase, attacks, killsObserved } });
}

test('an unproductive active umbrella fight returns the live handle without cancellation', async t => {
  const reports = Array.from({ length: 7 }, () => umbrellaPoll('fighting'));
  const { result, calls } = await follow(t, reports, { name: 'run_objective' });
  assert.equal(result.structuredContent.handoff.reasonCode, 'no_progress');
  assert.match(result.content[0].text, /30 seconds/);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('observed umbrella attacks and kills renew the review window', async t => {
  const reports = Array.from({ length: 16 }, (_, i) => umbrellaPoll('fighting', i < 5 ? 0 : 1, i < 10 ? 0 : 1));
  const { result, calls } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
  assert.equal(calls.some(call => call.tool === 'cancel_foreground_action'), false);
});

test('quiet umbrella waiting remains exempt from no-progress review', async t => {
  const reports = Array.from({ length: 12 }, () => umbrellaPoll('waiting', 0, 0));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});

test('invalid umbrella progress counters cannot manufacture a stall', async t => {
  const reports = Array.from({ length: 12 }, () => umbrellaPoll('fighting', -1, 0));
  const { result } = await follow(t, [...reports, settled, settled], { name: 'run_objective' });
  assert.equal(result, settled);
});
