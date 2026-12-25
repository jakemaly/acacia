import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture, registry } from "../../test-support/bot.js";
import { worldOf } from "../../test-support/world.js";
import { asVec3 } from "../../utils/geometry.js";
import { objectiveSchema } from "./contract.js";
import { planDragonBedStation, verifyDragonBedStation } from "./dragon-bed-station.js";
import { objectiveRoute } from "./routes.js";

const baseY = 63;
const fountain = new Vec3(0, baseY, 0);

function endIsland(obsidian: number, extra: Record<string, string> = {}) {
  const cells = {
    "0,63,0": "bedrock", "0,64,0": "bedrock", "0,65,0": "bedrock", "0,66,0": "bedrock",
    "3,63,0": "bedrock", "-3,63,0": "bedrock", "0,63,3": "bedrock", "0,63,-3": "bedrock",
    ...extra,
  } as Record<string, string>;
  const blockAt = (position: Vec3) => {
    const cell = position.floored();
    const location = `${cell.x},${cell.y},${cell.z}`;
    return worldOf({ [location]: cells[location] ?? (cell.y <= baseY ? "end_stone" : "air") })(cell);
  };
  const metadata: unknown[] = [];
  const healthIndex = registry.entitiesByName.ender_dragon.metadataKeys?.indexOf("health");
  assert.ok(healthIndex !== undefined && healthIndex >= 0);
  metadata[healthIndex] = 200;
  const dragon = { id: 3, isValid: true, name: "ender_dragon", position: new Vec3(0, 67, 0), metadata };
  const bot = botFixture({ dimension: "the_end", position: new Vec3(12.5, 64, 0.5), entities: { 3: dragon },
    items: [{ name: "obsidian", count: obsidian }, { name: "red_bed", count: 12 }], blocks: blockAt },
  { version: "1.21.4", findBlocks: () => [fountain] });
  return { bot, cells };
}

test("plan anchors the rotated roofless platform to native bedrock and validates the observed build", () => {
  const { bot, cells } = endIsland(16, { "4,66,-1": "end_stone" });
  const result = planDragonBedStation(bot);
  assert.equal(result.kind, "planned");
  if (result.kind !== "planned") return;
  const { station } = result;
  assert.deepEqual(station.head, { x: 1, y: 70, z: 0 });
  assert.deepEqual(station.foot, { x: 1, y: 70, z: -1 });
  assert.deepEqual(station.stance, { x: 4, y: 65, z: -1 });
  assert.ok(asVec3(station.approach).distanceTo(new Vec3(6, 65, 0)) <= 2);
  assert.equal(station.obsidian, 15);
  assert.equal(station.build.blocks.some(cell => cell.x === 0 && cell.z === 0), false);
  assert.equal(station.build.blocks.find(cell => cell.x === 4 && cell.y === 66 && cell.z === -1)?.block_name, "air");
  assert.match(verifyDragonBedStation(bot, station) ?? "", /verified obsidian/);
  for (const cell of station.build.blocks) cells[`${cell.x},${cell.y},${cell.z}`] = cell.block_name;
  assert.equal(verifyDragonBedStation(bot, station), null);
  cells["4,66,-1"] = "obsidian";
  assert.match(verifyDragonBedStation(bot, station) ?? "", /verified air/);
});

test("an unrelated existing structure makes the station choose another fountain side", () => {
  const { bot } = endIsland(16, { "4,65,-1": "chest" });
  const result = planDragonBedStation(bot);
  assert.equal(result.kind, "planned");
  if (result.kind !== "planned") return;
  assert.notDeepEqual(result.station.stance, { x: 4, y: 65, z: -1 });
  assert.ok(!result.station.build.blocks.some(cell => cell.x === 4 && cell.y === 65 && cell.z === -1));
});

test("stock shortfall refuses to start a build and a missing rim cannot be mistaken for the fountain", () => {
  const { bot, cells } = endIsland(8);
  assert.deepEqual(planDragonBedStation(bot),
    { kind: "blocked", reason: "The cheapest supported bed station needs 15 obsidian; 8 carried." });
  cells["3,63,0"] = "end_stone";
  assert.match((planDragonBedStation(bot) as { reason: string }).reason, /intact bedrock fountain/);
});

test("the native route bounds returns to the same built station after pre-shot displacements", () => {
  for (const bedsUsed of [0, 1]) {
    const { bot, cells } = endIsland(16);
    bot.game.hardcore = true;
    const plan = planDragonBedStation(bot);
    assert.equal(plan.kind, "planned");
    const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "dragon_fight" }));
    const success = { status: "succeeded" as const };
    const nextAction = (result?: typeof success) => {
      const step = result ? route.next(result) : route.next();
      assert.ok(!step.done);
      return step.value.action;
    };
    assert.equal(nextAction(), "wait_for_dragon_fountain");
    assert.equal(nextAction(success), "wait_for_dragon_fountain");
    assert.equal(nextAction(success), "navigate");
    assert.equal(nextAction(success), "build_structure");
    for (const cell of plan.station.build.blocks) cells[`${cell.x},${cell.y},${cell.z}`] = cell.block_name;
    assert.equal(nextAction(success), "wait_for_dragon_fountain");
    assert.equal(nextAction(success), "navigate");
    const armed = route.next(success);
    assert.ok(!armed.done);
    assert.equal(armed.value.action, "dragon_bed");
    bot.entity.position.set(9.8, 64, 1.5);
    const displaced = { status: "failed" as const, error: "Stand in the requested supported bed stance.",
      bed: { state: "perch_window", released: bedsUsed > 0, explosionObserved: bedsUsed > 0, bedGone: bedsUsed > 0,
        dragonDied: false, dragonHealthBefore: 200, dragonHealthAfter: 200, minimumPlayerHealth: 20,
        cycle: { complete: false, bedsUsed, healthAtStart: 200, damage: 0, shots: [], closestHeadDistance: null, lastPhase: 0 } } };
    if (bedsUsed) {
      const recovery = route.next(displaced);
      assert.ok(!recovery.done, "remaining beds are used on the next landing");
      assert.equal(recovery.value.action, "wait_for_dragon_fountain");
      assert.deepEqual(recovery.value.args, {});
      continue;
    }
    for (let retry = 0; retry < 40; retry++) {
      const wait = route.next(displaced);
      assert.ok(!wait.done);
      assert.deepEqual(wait.value.args, { breath_clear_at: plan.station.stance });
      if (retry === 0) {
        route.next(success);
        const breath = route.next({ status: "failed", error: "Breath closed the route." });
        assert.ok(!breath.done, "a refused route waits for the breath again");
        assert.equal(breath.value.action, "wait_for_dragon_fountain");
        retry++;
      }
      const recovery = route.next(success);
      assert.ok(!recovery.done);
      assert.equal(recovery.value.action, "navigate");
      assert.deepEqual(recovery.value.args, { ...plan.station.stance, range: 0, dig: false, scaffold: false });
      assert.deepEqual(route.next(success).value, armed.value);
    }
    const stopped = route.next(displaced);
    assert.ok(stopped.done);
    assert.equal(stopped.value.blocked, displaced.error);
  }
});
