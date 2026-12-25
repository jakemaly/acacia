import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessTools } from '../src/harness-tools.mjs';
import { objectiveLedgerFile, openObjectiveLedger } from '../src/objective-ledger.mjs';

const id = '12345678-1234-1234-1234-123456789abc';
const other = '22345678-1234-1234-1234-123456789abc';

test('restore uses only allowlisted objective evidence and reconciles interrupted work without replay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await openObjectiveLedger(directory);
  await first.admitted(id, { kind: 'fortress_sortie', return_portal: { x: 1, y: 64, z: 2, incidental: 'hidden name' } });
  await first.progressed({ actionId: id, state: 'running', completed: 2, total: 4,
    position: { dimension: 'the_nether', x: 0, y: 64, z: 3, spectator: 'hidden name' } });
  const path = join(directory, objectiveLedgerFile);
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(snapshot.entries[0].position.z, 3);
  assert.doesNotMatch(JSON.stringify(snapshot), /hidden name/);
  snapshot.entries[0].blocker = 'untrusted history';
  await writeFile(path, JSON.stringify(snapshot));
  const resumed = await openObjectiveLedger(directory);
  assert.match(resumed.summary(), /running, 2\/4 verified steps/);
  assert.doesNotMatch(resumed.summary(), /untrusted history/);
  await resumed.reconcile({ active: { actionId: other }, awaitingResult: null });
  assert.match(resumed.summary(), /unknown, 2\/4 verified steps/);
  await resumed.settled(id, { status: 'failed' });
  assert.match(resumed.summary(), /failed, 2\/4 verified steps/);
});

test('retry history identifies the same failed approach despite reordered keys', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ledger = await openObjectiveLedger(directory);
  await ledger.admitted(id, { kind: 'mine', targets: [{ x: 1, y: 2 }] });
  await ledger.settled(id, { status: 'partial' });
  const method = { kind: 'mine', targets: [{ y: 2, x: 1 }] };
  await ledger.admitted(other, method);
  await ledger.settled(other, { status: 'failed' });
  assert.match(ledger.summary(method), /same method.*twice/);
  assert.doesNotMatch(ledger.summary({ ...method, targets: [{ x: 2, y: 2 }] }), /same method/);
});

test('resume retains observed portal and inventory facts for the same world only', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-world-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = join(directory, 'run.json');
  const identity = { id: 'a'.repeat(12), seed: '-123' };
  await writeFile(manifest, JSON.stringify(identity));
  const ledger = await openObjectiveLedger(directory);
  await ledger.admitted(id, { kind: 'fortress_sortie' });
  await ledger.settled(id, { status: 'partial', objective: { verified: {
    returnPortal: { x: 21, y: 52, z: -75, name: 'hidden name' }, rods: 2, returned: true, raw: 'hidden name',
    fortress: { kind: 'nether_bricks', position: { x: 85, y: 60, z: 40, name: 'hidden name' } },
  } } });
  const restored = await openObjectiveLedger(directory);
  assert.match(restored.summary(), /"returnPortal":\{"x":21,"y":52,"z":-75\}/);
  assert.match(restored.summary(), /"fortress":\{"kind":"nether_bricks","position":\{"x":85,"y":60,"z":40\}\}/);
  assert.match(restored.summary(), /"rods":2/);
  assert.doesNotMatch(restored.summary(), /hidden name/);
  await writeFile(manifest, JSON.stringify({ ...identity, seed: '-321' }));
  assert.equal((await openObjectiveLedger(directory)).summary(), '');
});

test('skill discovery hides private tools and dispatches only a named skill with its required arguments', async () => {
  const calls = [];
  const tool = label => ({ label, description: `Action ${label}`, parameters: {
    properties: { block: {}, rationale: {} }, required: ['block', 'rationale'],
  }, execute: async (_id, args) => { calls.push({ label, args }); return { isError: false }; } });
  const tools = harnessTools(['run_objective', 'navigate', 'read_recent_events', 'note_read'].map(tool), { summary: () => '' });
  const byName = label => tools.find(action => action.label === label);
  assert.equal(byName('navigate'), undefined);
  assert.equal((await byName('discover_skill').execute(id, {})).content[0].text, 'navigate');
  assert.deepEqual(await byName('discover_skill').execute(id, { skill: '' }), {
    content: [{ type: 'text', text: 'navigate' }], isError: false,
  });
  assert.match((await byName('discover_skill').execute(id, { skill: 'navigate' })).content[0].text, /block/);
  const use = args => byName('use_skill').execute(id, { rationale: 'Reach the requested goal.', ...args });
  assert.equal((await use({ skill: 'note_read', arguments: {} })).isError, true);
  assert.equal((await use({ skill: 'navigate', arguments: {} })).isError, true);
  assert.equal((await use({ skill: 'navigate', arguments: { block: 'stone', submission_id: 'override' } })).isError, true);
  assert.equal((await use({ skill: 'navigate', arguments: { block: 'stone' } })).isError, false);
  assert.deepEqual(calls, [{ label: 'navigate', args: { block: 'stone', rationale: 'Reach the requested goal.' } }]);
});

test('an unavailable skill returns exact public names without guessing which action to run', async () => {
  const labels = ['run_objective', 'enter_nether_portal', 'enter_end_portal', 'navigate', 'note_read', 'read_recent_events'];
  const tools = harnessTools(labels.map(label => ({ label, execute: () => assert.fail('Discovery must not execute an action') })),
    { summary: () => '' });
  const byName = label => tools.find(action => action.label === label);
  const missing = await byName('discover_skill').execute(id, { skill: 'use_portal' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /enter_end_portal, enter_nether_portal/);
  assert.doesNotMatch(missing.content[0].text, /navigate|note_read|read_recent_events/);
  const unknown = await byName('use_skill').execute(id, { skill: 'unknown', arguments: {} });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /enter_end_portal, enter_nether_portal, navigate/);
  assert.doesNotMatch(unknown.content[0].text, /note_read|read_recent_events/);
});

test('small coordinate edits cannot reset an empty pearl hunt, but a new area or pickup can', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'run.json'), JSON.stringify({ id: '0123456789ab', seed: '31' }));
  const ledger = await openObjectiveLedger(directory);
  const position = { x: 102, y: 76, z: 120, dimension: 'the_nether' };
  for (const [index, action] of [id, other].entries()) {
    await ledger.admitted(action, { kind: 'pearls', approach: [{ ...position, x: 101 + index }] });
    await ledger.settled(action, { status: 'partial', objective: { verified: { pearls: 0 }, position } });
  }
  const saved = await openObjectiveLedger(directory);
  const state = { position, dimension: 'the_nether', pearls: 0 };
  assert.equal(saved.emptyHuntsHere(state), true);
  assert.equal(saved.emptyHuntsHere({ ...state, pearls: 1 }), false);
  assert.equal(saved.emptyHuntsHere({ ...state, dimension: 'overworld' }), false);
  assert.equal(saved.emptyHuntsHere({ ...state, position: { ...position, z: 150 } }), false);
});
