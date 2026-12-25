import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hardcoreSharedPrompt, hardcoreStagePrompt, hardcoreSituation, resolveHardcoreStage, stagePromptDigest } from '../src/hardcore-stages.mjs';

const now = Date.parse('2026-12-06T06:30:00.000Z');
const at = new Date(now).toISOString();
const idle = { active: null, awaitingResult: null, storageError: null };
const readyKit = [
  ['Beds', 12], ['Obsidian', 16], ['Pickaxe', 1], ['Scaffold', 64], ['Food', 16],
].map(([recommendation, required]) => ({ recommendation, carried: required, required }));
const cell = { x: -28, y: 81, z: 350 };
const resources = values => Object.entries(values).map(([name, count]) => ({ name, count }));
const state = (dimension, values = {}, additions = {}) => ({
  observedAt: at, dimension, gameMode: 'survival', vitals: { health: 20, food: 20, burning: false },
  position: { x: 0, y: 64, z: 0, onGround: true, inLava: false },
  inventory: { stacks: resources(values), freeSlots: 6 },
  activity: { owner: 'idle', activeAction: null }, nearby: { hostiles: [], droppedItems: [] },
  ...additions,
});
const select = (status, options) => resolveHardcoreStage({ status, foreground: idle, now, ...options });
const receipt = (id, result) => ({ id, at, result });

test('each system prompt describes the current assignment without leaking the final goal before the End', () => {
  assert.match(stagePromptDigest, /^[0-9a-f]{64}$/);
  const early = ['establish', 'nether_entry', 'blaze_materials', 'end_kit', 'stronghold'];
  for (const stage of early) assert.doesNotMatch(hardcoreSharedPrompt + hardcoreStagePrompt(stage), /Ender Dragon|one.cycle|dragon_fight/i);
  assert.match(hardcoreSharedPrompt, /CRAFT AND USE A SHIELD, AND KEEP A BACKUP SHIELD/);
  assert.match(hardcoreStagePrompt('dragon_bed'), /one_cycle/);
  assert.match(hardcoreStagePrompt('dragon_recovery'), /conventional/);
});

test('established capability comes from current equipment and food, regardless of its source', () => {
  const readiness = { autoEdibleFood: 1 };
  assert.equal(select(state('overworld', { wooden_pickaxe: 1 }, { hardcoreReadiness: readiness })).stage, 'establish');
  assert.equal(select(state('overworld', { diamond_pickaxe: 1 })).stage, 'establish');
  const established = select(state('overworld', { diamond_pickaxe: 1 }, { hardcoreReadiness: readiness }));
  assert.equal(established.stage, 'nether_entry');
  assert.equal(established.handoff.shieldsCarried, 0);
  const restock = select(state('overworld', {}, { hardcoreReadiness: { autoEdibleFood: 0 } }), { previous: established.progress });
  assert.equal(restock.stage, 'nether_entry');
  assert.equal(restock.handoff.starterPickaxe, null);
});

test('eight rods cannot promote a bot still in the Nether', () => {
  const entry = receipt('entry', { status: 'succeeded', objective: { kind: 'nether_portal', verified: {
    from: 'overworld', arrived: 'the_nether', returnPortal: cell,
  } } });
  const there = select(state('the_nether', { blaze_rod: 8 }), { receipts: [entry] });
  assert.equal(there.stage, 'blaze_materials');
  assert.equal(there.handoff.missingRods, 0);
  assert.deepEqual(there.handoff.waypoints.netherReturn.position, cell);
  const away = select(state('overworld', { blaze_rod: 8 }), { previous: there.progress });
  assert.equal(away.stage, 'end_kit');
  const spent = select(state('overworld', { blaze_rod: 5, blaze_powder: 2, ender_eye: 1 }), { previous: there.progress });
  assert.equal(spent.stage, 'blaze_materials');
  assert.equal(spent.handoff.powderEquivalent, 13);
  assert.equal(spent.handoff.missingRods, 2);
});

test('native observations distinguish a stale, destroyed and unloaded return portal', () => {
  const old = { position: cell, dimension: 'the_nether', observedAt: new Date(now - 120_000).toISOString() };
  const previous = { visitedNether: true, waypoints: { netherReturn: old } };
  const status = state('the_nether');
  assert.equal(select(status, { previous }).handoff.waypoints.netherReturn.recheck, true);
  const read = name => receipt(name, { status: 'succeeded', blocks: { dimension: 'the_nether', cells: [{ ...cell, name }] } });
  assert.equal(select(status, { previous, receipts: [read('unloaded')] }).handoff.waypoints.netherReturn.recheck, true);
  assert.equal(select(status, { previous, receipts: [read('air')] }).handoff.waypoints, undefined);
});

test('the end kit uses native counts without imposing a second shield, food or scaffold policy', () => {
  const ready = { hardcoreReadiness: { autoEdibleFood: 16, entryKit: readyKit } };
  const enough = { ender_eye: 15 };
  assert.equal(select(state('overworld', enough, ready)).stage, 'stronghold');
  const missingBed = readyKit.map((item, index) => ({ ...item, carried: item.required - (index === 0 ? 1 : 0) }));
  const loss = select(state('overworld', enough, { hardcoreReadiness: { autoEdibleFood: 16, entryKit: missingBed } }));
  assert.equal(loss.stage, 'end_kit');
  assert.equal(loss.handoff.kit[0].carried, 11);
  assert.equal(select(state('overworld', enough)).stage, 'end_kit');
});

test('native socket observations replace the initial Eye budget, and a verified open portal requires no Eyes', () => {
  const open = receipt('open', { status: 'succeeded', dimension: 'overworld', target: cell,
    portal: { kind: 'end', eyesAfter: 12, activated: true, portalAfter: 9, center: { ...cell, x: cell.x + 2 } } });
  const ready = { hardcoreReadiness: { autoEdibleFood: 16, entryKit: readyKit } };
  const activation = select(state('overworld', {}, ready), { receipts: [open] });
  assert.equal(activation.stage, 'stronghold');
  assert.equal(activation.handoff.eyeTarget, 0);
  const partial = receipt('partial', { status: 'partial', dimension: 'overworld', target: cell,
    portal: { kind: 'end', eyesAfter: 9, activated: false, portalAfter: 0 } });
  const atFrame = select(state('overworld', { ender_eye: 3 }, ready), { receipts: [partial] });
  assert.equal(atFrame.stage, 'stronghold');
  assert.equal(atFrame.handoff.eyeTarget, 3);
});

test('Eye losses during an admitted stronghold search use the socket floor until the frame is confirmed', () => {
  const kit = { hardcoreReadiness: { autoEdibleFood: 16, entryKit: readyKit } };
  const carrying = eyes => state('overworld', { ender_eye: eyes, blaze_powder: 5 }, kit);
  assert.equal(select(carrying(14)).stage, 'end_kit');

  const departure = select(carrying(15));
  assert.equal(departure.stage, 'stronghold');
  const previous = JSON.parse(JSON.stringify({ ...departure.progress, strongholdDeparted: true }));
  const enRoute = select(carrying(14), { previous });
  assert.equal(enRoute.stage, 'stronghold');
  assert.equal(enRoute.handoff.eyeTarget, 12);
  assert.equal(select(carrying(11), { previous }).stage, 'end_kit');
});

test('a living positioned End arrival hands off even when the composite receipt was partial', () => {
  const partial = receipt('crossing', { status: 'partial', objective: { kind: 'stronghold', verified: {
    frame: cell, activated: true,
  } } });
  const trial = select(state('minecraft:the_end'), { receipts: [partial] });
  assert.equal(trial.stage, 'dragon_bed');
  assert.equal(trial.handoff.waypoints, undefined);
});

test('one-cycle retry is kept open for recoverable beds, and a witnessed kill never starts conventional recovery', () => {
  const failed = receipt('fight', { status: 'partial', objective: { kind: 'dragon_fight', verified: {
    oneCycle: false, bedsUsed: 5, bedDamage: 126.15, dragonDeathObserved: false,
  } } });
  const endFight = { dragons: [{ health: 90, phaseName: 'holding_pattern' }] };
  const before = state('the_end', { white_bed: 7 }, { endFight });
  assert.equal(select(before, { receipts: [failed] }).stage, 'dragon_recovery');
  before.nearby.droppedItems.push({ name: 'white_bed', count: 1 });
  assert.equal(select(before, { receipts: [failed] }).stage, 'dragon_bed');
  const kitRefusal = receipt('kit-refusal', { status: 'failed', objective: { kind: 'dragon_fight', verified: { bedsCarried: 6 } } });
  assert.equal(select(state('the_end', { white_bed: 6 }, { endFight }), { receipts: [kitRefusal] }).stage, 'dragon_recovery');
  const dying = receipt('killed', { status: 'partial', objective: { kind: 'dragon_fight', verified: {
    bedsUsed: 8, dragonDeathObserved: true,
  } } });
  assert.equal(select(state('the_end', {}, { endFight }), { receipts: [failed, dying] }).stage, 'dragon_bed');
});

test('confirming a stage cannot release a current action, unread receipt, danger or unsafe observation', () => {
  const end = state('the_end');
  assert.equal(select(end).canRotate, true);
  assert.equal(select(end, { foreground: { ...idle, awaitingResult: { actionId: 'old' } } }).canRotate, false);
  assert.equal(select(end, { foreground: { ...idle, active: { actionId: 'still-running' } } }).canRotate, false);
  assert.equal(select(end, { foreground: {} }).canRotate, false);
  assert.equal(select(end, { survival: { dangers: [{ unresolved: true, stale: false }] } }).canRotate, false);
  assert.equal(select({ ...end, position: { ...end.position, onGround: false } }).canRotate, false);
  assert.equal(select(end, { now: now + 16_000 }), null);
  assert.equal(select(end, { terminal: true }), null);
  assert.equal(select({ ...end, vitals: { health: 0 } }), null);
  const status = { status: 'succeeded', situation: end };
  assert.equal(hardcoreSituation({ response: { data: { result: status } } }), end);
  assert.equal(hardcoreSituation({ response: { data: { output: { result: status } } } }), end);
});
