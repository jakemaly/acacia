import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime, Navigate } from "../../navigation/index.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { createMovementCatalogue } from "../../navigation/movements/catalogue.js";
import { IncrementalSearch } from "../../navigation/search/search.js";
import { botFixture, type FakeBot } from "../../test-support/bot.js";
import { WELL_FED, observation, planningStart } from "../../test-support/navigation.js";
import { blockNamed } from "../../test-support/world.js";
import { createStrongholdStairSkill } from "./stronghold-stairs.js";

function navigationFor(bot: FakeBot, navigate: Navigate): NavigationRuntime {
  const world = { blockAt: (x: number, y: number, z: number) => {
    const position = new Vec3(x, y, z);
    return observeMineflayerBlock(blockNamed(bot.blockAt(position)!.name, position));
  } };
  return { world, navigate } as NavigationRuntime;
}

test("each cut admits exactly the supported lateral drop into the next tread", async () => {
  const bot = botFixture({ position: new Vec3(0.5, 65, 0.5), groundY: 64, items: [{ name: "iron_pickaxe", count: 1 }],
    blocks: { "1,65,0": "stone", "1,66,0": "stone" } });
  const navigation = navigationFor(bot, async ({ goal, movements }) => {
    const start = { x: 0, y: 65, z: 0 };
    const stair = { x: 1, y: 64, z: 0 };
    assert.equal(movements.maximumDrop, 1);
    assert.equal(movements.maximumBucketDrop, 0);
    assert.equal(movements.allowPlacing, false);
    assert.equal(movements.decideMovement?.("drop", start, stair).kind, "allowed");
    assert.equal(movements.decideMovement?.("drop", start, { x: 0, y: 64, z: 0 }).kind, "prohibited");
    assert.equal(movements.decideMovement?.("drop", start, { x: 1, y: 62, z: 0 }).kind, "prohibited");
    const resolved = goal.resolve(observation(start.x, start.y, start.z));
    assert.equal(resolved.kind, "active");
    const search = new IncrementalSearch({ id: "supported-stair", start: planningStart(start, 0), goal: resolved,
      now: () => 0, context: { world: navigation.world, policy: movements, player: WELL_FED, catalogue: createMovementCatalogue() } });
    const planned = search.advance({ maximumExpansions: 16 });
    assert.equal(planned.kind, "complete");
    assert.equal(planned.plan.steps.length, 1);
    const digs = planned.plan.steps[0]?.operations.filter(step => step.kind === "break").map(step => step.position);
    assert.deepEqual(digs?.sort((a, b) => a.y - b.y), [stair, { ...stair, y: 65 }, { ...stair, y: 66 }]);
    bot.entity.position.set(1.5, 64, 0.5);
    return { status: "completed", elapsedMs: 1 };
  });
  const signal = new AbortController().signal;
  const skill = createStrongholdStairSkill(bot, navigation);
  const result = await skill.begin(skill.parse({ frame: { x: 0, y: 63, z: 0 } }), signal, () => {})({ signal });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.descent, { depth: 1, position: { x: 1, y: 64, z: 0 }, targetY: 64 });
});

test("a flooded or unstable adjacent clearance stops before asking navigation to mine", async () => {
  const bot = botFixture({ position: new Vec3(0.5, 65, 0.5), groundY: 64, items: [{ name: "iron_pickaxe", count: 1 }],
    blocks: { "1,65,0": "lava", "-1,65,0": "water", "0,66,1": "gravel", "0,66,-1": "sand" } });
  let attempts = 0;
  const skill = createStrongholdStairSkill(bot, navigationFor(bot, async () => {
    attempts++;
    return { status: "stopped", reason: "unsafe route was requested", elapsedMs: 0 };
  }));
  const signal = new AbortController().signal;
  const result = await skill.begin(skill.parse({ frame: { x: 0, y: 60, z: 0 } }), signal, () => {})({ signal });
  assert.equal(result.status, "failed");
  assert.match("error" in result ? result.error : "", /No adjacent lower tread/);
  assert.equal(attempts, 0);
  assert.equal(result.descent.depth, 0);
});
