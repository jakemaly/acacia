import assert from 'node:assert/strict';
import test from 'node:test';
import { deterministicProfileForFixture, nextDeterministicObjective } from '../src/deterministic-progression.mjs';
import { labFixtures } from '../src/labs.mjs';

const fixtures = await labFixtures();
const prepare = deterministicProfileForFixture(fixtures.find(fixture => fixture.id === 'harness-prepare-loadout'));
const fortress = deterministicProfileForFixture(fixtures.find(fixture => fixture.id === 'harness-fortress-return'));
const stack = (name, count = 1, options = {}) => ({ name, count, ...options });
const state = (dimension, stacks) => ({ dimension, vitals: { health: 20 }, inventory: { stacks } });

test('matched preparation uses one known six-iron objective and reports the precise remaining ingredients', () => {
  const ready = [stack('stone_pickaxe'), stack('coal', 2), stack('furnace')];
  const initial = nextDeterministicObjective(prepare, { status: state('overworld', ready) });
  assert.deepEqual(initial.objective, {
    kind: 'prepare', workstation: { x: 20, y: 141, z: 0 }, gather: [{ block_name: 'iron_ore', count: 6 }],
    smelt: { item_name: 'raw_iron', count: 6, fuel_item_name: 'coal', temporary_workstation: true },
    craft: { items: [{ item_name: 'iron_pickaxe', count: 1, equip_to: 'hand' }, { item_name: 'shield', count: 2, equip_to: 'off-hand' }] },
  });
  const resumed = nextDeterministicObjective(prepare, {
    status: state('overworld', [...ready, stack('raw_iron', 2), stack('iron_ingot', 1)]), previousObjective: initial.objective,
    previous: { status: 'partial' },
  });
  assert.equal(resumed.objective.gather[0].count, 3);
  assert.equal(resumed.objective.smelt.count, 5);
});

test('observed shield durability chooses the exact equipped copy or completes the loadout', () => {
  const fresh = { slot: 11, durability: { remaining: 336, maximum: 336 } };
  const old = { slot: 45, location: 'off-hand', durability: { remaining: 128, maximum: 336 } };
  const ready = [stack('iron_pickaxe'), stack('shield', 1, old), stack('shield', 1, fresh)];
  const equip = nextDeterministicObjective(prepare, { status: state('overworld', ready) });
  assert.deepEqual(equip.objective, { kind: 'prepare', equip: { items: [{ item_name: 'shield', destination: 'off-hand', source_slot: 11 }] } });
  const complete = [stack('iron_pickaxe'), stack('shield', 1, { ...old, durability: fresh.durability }), stack('shield')];
  assert.equal(nextDeterministicObjective(prepare, { status: state('overworld', complete) }).kind, 'complete');
});

test('matched fortress uses its known portal and only completes after the return with rods', () => {
  const next = nextDeterministicObjective(fortress, { status: state('minecraft:the_nether', [stack('blaze_rod')]) });
  assert.deepEqual(next.objective, fortress.sortie);
  assert.equal(nextDeterministicObjective(fortress, { status: state('overworld', [stack('blaze_rod')]) }).kind, 'complete');
  assert.match(nextDeterministicObjective(fortress, { status: state('overworld', []) }).reason, /0\/1/);
});

test('unknown effects and unchanged blocked approaches require a decision instead of duplicate submissions', () => {
  const status = state('the_nether', []);
  const repeated = nextDeterministicObjective(fortress, { status, previousObjective: fortress.sortie,
    previous: { status: 'partial', objective: { blocked: 'Fortress corridor closed.' } } });
  assert.deepEqual(repeated, { kind: 'decision', reason: 'Fortress corridor closed.' });
  const unknown = nextDeterministicObjective(fortress, { status,
    previous: { status: 'failed', objective: { steps: [{ status: 'unknown' }] } } });
  assert.match(unknown.reason, /uncertain physical effects/);
  const active = { ...status, foreground: { active: { action: 'run_objective' } } };
  assert.match(nextDeterministicObjective(fortress, { status: active }).reason, /existing foreground owner/);
});
