import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture, registry } from "../../../test-support/bot.js";
import type { HostileContext } from "../../perception/combat/context.js";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "../../policy/combat/contract.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import {
  createHostileStepFieldProvider,
  HIDE_EXPOSURE_PENALTY,
  HOSTILE_AVOIDANCE_CAP,
  SEVERE_AVOIDANCE_STACK,
} from "./hostile-field.js";
import { DEFAULT_NAVIGATION_POLICY } from "../../../navigation/policy.js";

const SEVERE_CAP = HOSTILE_AVOIDANCE_CAP * SEVERE_AVOIDANCE_STACK;

interface Mob {
  readonly id: number;
  readonly name: string;
  readonly x: number;
  readonly y?: number;
  readonly z?: number;
  readonly kind?: string;
  readonly metadata?: readonly unknown[];
}

interface BotOptions {
  readonly health?: number;
  readonly raycast?: (from: Vec3, direction: Vec3, range: number) => unknown;
}

function botWith(mobs: readonly Mob[], options: BotOptions = {}): Bot {
  return botFixture(
    {
      position: new Vec3(0, 0, 0),
      blocks: () => null,
      time: { timeOfDay: 18_000 },
      entities: Object.fromEntries(
        mobs.map((mob) => [
          mob.id,
          {
            id: mob.id,
            name: mob.name,
            displayName: mob.name,
            type: "hostile",
            kind: "kind" in mob ? mob.kind : "Hostile mobs",
            isValid: true,
            metadata: mob.metadata ?? [],
            position: new Vec3(mob.x, mob.y ?? 0, mob.z ?? 0),
            width: 0.6,
            height: 1.95,
          },
        ]),
      ),
    },
    { health: options.health ?? 20, world: { raycast: options.raycast ?? (() => null) } },
  );
}

function piglinFlags(flags: number): unknown[] {
  const metadata: unknown[] = [];
  metadata[registry.entitiesByName.piglin!.metadataKeys!.indexOf("mob_flags")] = flags;
  return metadata;
}

function context(
  options: { attackers?: number[]; resolved?: number[] } = {},
): HostileContext & { policy: CombatPolicy } {
  return {
    policy: DEFAULT_COMBAT_POLICY,
    resolvedIds: new Set(options.resolved),
    attackerIds: new Set(options.attackers),
    unreachableIds: new Set(),
  };
}

function fieldFor(mobs: readonly Mob[], threats = context(), options: BotOptions = {}) {
  return createHostileStepFieldProvider(botWith(mobs, options), threats, () => null, () => DEFAULT_NAVIGATION_POLICY)();
}

test("nothing to avoid is no field at all", () => {
  assert.equal(fieldFor([]), null);
  assert.equal(fieldFor([{ id: 7, name: "cow", x: 2, kind: "Passive mobs" }]), null);
  assert.equal(fieldFor([{ id: 7, name: "zombie", x: 2 }], context({ resolved: [7] })), null);
});

test("an admitted evade keeps proximity costs without repricing its escape as a new hide", () => {
  const bot = botWith([{ id: 7, name: "zombie", x: 10 }], { health: 7 });
  let response: "evade" | null = "evade";
  const provider = createHostileStepFieldProvider(bot, context(), () => response, () => DEFAULT_NAVIGATION_POLICY);
  const escaping = provider();
  assert.equal(escaping?.costAt(6, 0, 0), 10);
  response = null;
  const ordinary = provider();
  assert.equal(ordinary?.costAt(6, 0, 0), 10 + HIDE_EXPOSURE_PENALTY);
  assert.notEqual(escaping?.fingerprint, ordinary?.fingerprint);
});

test("a hostile's cost falls off linearly to nothing at its radius, measured in three dimensions", () => {
  const field = fieldFor([{ id: 7, name: "zombie", x: 0, y: 0, z: 0 }]);
  assert.notEqual(field, null);
  if (!field) return;

  for (const [cell, cost] of [
    [[0, 0, 0], 20],
    [[2, 0, 0], 15],
    [[4, 0, 0], 10],
    [[6, 0, 0], 5],
    [[8, 0, 0], 0],
    [[20, 0, 0], 0],
    [[0, 4, 0], 10],
    [[0, 8, 0], 0],
    [[3, 0, 4], 20 * (1 - 5 / 8)],
  ] as const)
    assert.equal(field.costAt(cell[0], cell[1], cell[2]), cost, `cell ${cell}`);
});

test("live policy scales capped proximity for evasion and ordinary routes, preserves exposure, and expires", async () => {
  const bot = botWith(
    Array.from({ length: 8 }, (_, index) => ({ id: index + 2, name: "creeper", x: 0 })),
    { health: 7 },
  );
  let now = 0;
  const policy = new SurvivalPolicyState(bot, () => now);
  let response: "evade" | null = "evade";
  const provider = createHostileStepFieldProvider(bot, context(), () => response, () => policy.effective.navigation);
  const original = provider()!;
  assert.equal(original.costAt(0, 0, 0), SEVERE_CAP);
  for (const multiplier of [2, 0.5, 0]) {
    await policy.edit({
      operation: "set",
      expected_revision: policy.snapshot().revision,
      changes: { navigation: { hostile_avoidance_multiplier: multiplier } },
      lifetime: { kind: "for", duration_ms: 1000 },
      reason: "Adjust route caution for this escape",
    });
    response = "evade";
    const escaping = provider()!;
    assert.equal(escaping.costAt(0, 0, 0), SEVERE_CAP * multiplier);
    assert.equal(escaping.costAt(24, 0, 0), 0, "the species radius stays unchanged");
    assert.notEqual(escaping.fingerprint, original.fingerprint);
    assert.equal(original.costAt(0, 0, 0), SEVERE_CAP, "an existing search keeps its snapshot");
    response = null;
    assert.equal(provider()!.costAt(0, 0, 0), SEVERE_CAP * multiplier + HIDE_EXPOSURE_PENALTY);
  }
  now = 1000;
  await policy.refresh();
  response = "evade";
  assert.equal(provider()!.costAt(0, 0, 0), SEVERE_CAP);
  assert.equal(provider()!.fingerprint, original.fingerprint);
  assert.deepEqual(policy.snapshot().overrides, []);
});

test("the species table prices what each hostile actually does", () => {
  const cells = (mob: Mob, at: readonly [number, number, number]) => {
    const field = fieldFor([mob]);
    return field ? field.costAt(at[0], at[1], at[2]) : 0;
  };

  assert.equal(cells({ id: 1, name: "creeper", x: 0 }, [0, 0, 0]), 50);
  assert.equal(cells({ id: 1, name: "creeper", x: 0 }, [11, 0, 0]), 50 * (1 - 11 / 24));
  assert.equal(cells({ id: 2, name: "skeleton", x: 0 }, [12, 0, 0]), 30 * (1 - 12 / 24));
  assert.equal(cells({ id: 3, name: "spider", x: 0 }, [0, 0, 0]), 15);
  assert.equal(cells({ id: 5, name: "wither_skeleton", x: 0 }, [0, 0, 0]), 50);
  assert.equal(cells({ id: 5, name: "wither_skeleton", x: 0 }, [6, 0, 0]), 50 * (1 - 6 / 24));
  assert.equal(cells({ id: 4, name: "drowned", x: 0 }, [0, 0, 0]), 20);
});

test("a mob that wins the fight on arrival is priced before it can start one", () => {
  const cells = (mob: Mob, at: readonly [number, number, number]) => {
    const field = fieldFor([mob]);
    return field ? field.costAt(at[0], at[1], at[2]) : 0;
  };

  for (const name of ["piglin_brute", "creeper", "wither_skeleton", "skeleton", "blaze", "ghast"]) {
    assert.ok(cells({ id: 1, name, x: 0 }, [16, 0, 0]) > 0, `${name} is priced at acquisition range`);
    assert.equal(cells({ id: 1, name, x: 0 }, [24, 0, 0]), 0, `${name} stops at its radius`);
  }
  assert.equal(cells({ id: 1, name: "piglin_brute", x: 0 }, [16, 0, 0]), 50 * (1 - 16 / 24));

  assert.equal(cells({ id: 2, name: "zombie", x: 0 }, [12, 0, 0]), 0);
  assert.equal(cells({ id: 2, name: "husk", x: 0 }, [12, 0, 0]), 0);
  assert.equal(cells({ id: 3, name: "spider", x: 0 }, [12, 0, 0]), 0);
});

test("overlapping hostiles sum, and the sum is capped at two terrain breaks", () => {
  const pair = fieldFor([
    { id: 7, name: "zombie", x: 0 },
    { id: 8, name: "zombie", x: 4 },
  ]);
  assert.notEqual(pair, null);
  if (!pair) return;
  assert.equal(pair.costAt(2, 0, 0), 30);
  assert.equal(pair.costAt(0, 0, 0), 20 + 10);

  const pack = fieldFor(Array.from({ length: 8 }, (_unused, index) => ({ id: index + 1, name: "creeper", x: 0 })));
  assert.notEqual(pack, null);
  if (!pack) return;
  assert.equal(pack.costAt(0, 0, 0), SEVERE_CAP);
  assert.equal(HOSTILE_AVOIDANCE_CAP, 50);
  assert.equal(SEVERE_CAP, 150);
});

test("the cap rises with the severe hostiles reaching a cell, so a group prices above one of them", () => {
  const brutes = (count: number) =>
    fieldFor(Array.from({ length: count }, (_unused, index) => ({ id: index + 1, name: "piglin_brute", x: 0 })));

  assert.equal(brutes(1)?.costAt(0, 0, 0), HOSTILE_AVOIDANCE_CAP);
  assert.equal(brutes(2)?.costAt(0, 0, 0), HOSTILE_AVOIDANCE_CAP * 2);
  assert.equal(brutes(3)?.costAt(0, 0, 0), SEVERE_CAP);
  assert.equal(brutes(12)?.costAt(0, 0, 0), SEVERE_CAP);

  const split = fieldFor([
    { id: 1, name: "piglin_brute", x: 0 },
    { id: 2, name: "piglin_brute", x: 0 },
    { id: 3, name: "piglin_brute", x: 80 },
  ]);
  assert.equal(split?.costAt(0, 0, 0), HOSTILE_AVOIDANCE_CAP * 2);

  const skeletons = fieldFor(
    Array.from({ length: 8 }, (_unused, index) => ({ id: index + 1, name: "skeleton", x: 0 })),
  );
  assert.equal(skeletons?.costAt(0, 0, 0), HOSTILE_AVOIDANCE_CAP);
});

test("a neutral costs nothing until it has been provoked", () => {
  assert.equal(fieldFor([{ id: 7, name: "piglin", x: 0 }]), null);
  assert.equal(fieldFor([{ id: 7, name: "zombified_piglin", x: 0 }]), null);

  const provoked = fieldFor([{ id: 7, name: "piglin", x: 0 }], context({ attackers: [7] }));
  assert.notEqual(provoked, null);
  assert.equal(provoked?.costAt(0, 0, 0), 20);
});

test("the fingerprint follows the threats and the blocks they stand in", () => {
  const still = fieldFor([{ id: 7, name: "zombie", x: 2.2, y: 0.0, z: 3.7 }]);
  const shuffled = fieldFor([{ id: 7, name: "zombie", x: 2.9, y: 0.0, z: 3.1 }]);
  const moved = fieldFor([{ id: 7, name: "zombie", x: 3.1, y: 0.0, z: 3.7 }]);
  const joined = fieldFor([
    { id: 7, name: "zombie", x: 2.2, y: 0.0, z: 3.7 },
    { id: 8, name: "zombie", x: 9.0, y: 0.0, z: 0.0 },
  ]);

  assert.equal(shuffled?.fingerprint, still?.fingerprint);
  assert.notEqual(moved?.fingerprint, still?.fingerprint);
  assert.notEqual(joined?.fingerprint, still?.fingerprint);
});

test("the fingerprint does not depend on the order the entity table was in", () => {
  const ascending = fieldFor([
    { id: 7, name: "zombie", x: 1 },
    { id: 8, name: "skeleton", x: 2 },
  ]);
  const descending = fieldFor([
    { id: 8, name: "skeleton", x: 2 },
    { id: 7, name: "zombie", x: 1 },
  ]);

  assert.equal(descending?.fingerprint, ascending?.fingerprint);
});

test("observed aggressive piglin is priced for avoidance without attacker attribution", () => {
  const piglin = { id: 7, name: "piglin", x: 0, metadata: piglinFlags(4) };
  assert.ok(fieldFor([piglin])?.costAt(0, 0, 0));
  assert.equal(fieldFor([{ ...piglin, metadata: piglinFlags(0) }]), null);
  assert.equal(fieldFor([piglin], context({ resolved: [7] })), null);
});

test("under the hide bar, a cell the hostile can see costs twenty terrain breaks more than one it cannot", () => {
  const wall = (from: Vec3, direction: Vec3, range: number) => {
    const to = from.plus(direction.scaled(range));
    return from.x < 4.5 !== to.x < 4.5 ? { position: { x: 4, y: 0, z: 0 } } : null;
  };
  const zombie = { id: 7, name: "zombie", x: 10 };
  const hurt = fieldFor([zombie], context(), { health: 7, raycast: wall });
  const healthy = fieldFor([zombie], context(), { health: 20, raycast: wall });
  assert.notEqual(hurt, null);
  assert.notEqual(healthy, null);
  if (!hurt || !healthy) return;

  assert.equal(hurt.costAt(6, 0, 0), 10 + HIDE_EXPOSURE_PENALTY);
  assert.equal(healthy.costAt(6, 0, 0), 10);
  assert.equal(hurt.costAt(3, 0, 0), 2.5);
  assert.equal(healthy.costAt(3, 0, 0), 2.5);
  assert.equal(hurt.costAt(4, 0, 0), 5 + HIDE_EXPOSURE_PENALTY);
  assert.equal(hurt.costAt(30, 0, 0), 0);
  assert.equal(HIDE_EXPOSURE_PENALTY, 500);
  assert.notEqual(hurt.fingerprint, healthy.fingerprint);

  const pack = fieldFor(
    Array.from({ length: 8 }, (_unused, index) => ({ id: index + 1, name: "creeper", x: 10 })),
    context(),
    { health: 7, raycast: wall },
  );
  assert.equal(pack?.costAt(9, 0, 0), SEVERE_CAP + HIDE_EXPOSURE_PENALTY);
});
