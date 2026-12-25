import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { botFixture } from "../../test-support/bot.js";
import { leaveEndermanShelter } from "./hunt-endermen-under-umbrella.js";

const plan = { stationCell: new Vec3(1, 100, 0), pillar: new Vec3(2, 100, 0), axis: "x" as const };

test("a supported uphill side exit is attempted when the direct side cells are blocked or unsupported", async () => {
  const bot = botFixture({ position: new Vec3(1.5, 100, 0.5), blocks: {
    "1,99,0": "stone", "1,100,1": "warped_stem", "-1,100,1": "stone",
  } });
  let routes = 0;
  const desired = { x: -1, y: 101, z: 1 };
  const navigation = { navigate: async ({ goal, movements }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    assert.equal(movements.allowDigging, false);
    assert.equal(movements.allowPlacing, false);
    routes++;
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active" && resolved.isSatisfied({ feet: desired, remainingScaffolds: 0, overlayId: "" }, {} as never)) {
      assert.equal(resolved.isSatisfied({ feet: { x: 1, y: 100, z: -1 }, remainingScaffolds: 0, overlayId: "" }, {} as never), false, "unsupported direct cell is excluded");
      assert.equal(resolved.isSatisfied({ feet: { x: 1, y: 100, z: 1 }, remainingScaffolds: 0, overlayId: "" }, {} as never), false, "blocked direct cell is excluded");
      bot.entity.position = new Vec3(-0.5, 101, 1.5);
      return { status: "completed", elapsedMs: 0 } as const;
    }
    return { status: "stopped", reason: "blocked", elapsedMs: 0 } as const;
  } } as unknown as NavigationRuntime;
  assert.equal(await leaveEndermanShelter(bot, navigation, plan, new AbortController().signal), true);
  assert.equal(routes, 1, "all eligible fallback cells share one navigator search");
  assert.deepEqual(bot.entity.position, new Vec3(-0.5, 101, 1.5));
});

test("a reported route completion is not an exit unless the body is grounded outside", async () => {
  const bot = botFixture({ position: new Vec3(1.5, 100, 0.5), groundY: 99 });
  const navigation = { navigate: async () => ({ status: "completed", elapsedMs: 0 }) } as unknown as NavigationRuntime;
  assert.equal(await leaveEndermanShelter(bot, navigation, plan, new AbortController().signal), false);
});

test("a direct supported exit remains the first choice", async () => {
  const bot = botFixture({ position: new Vec3(1.5, 100, 0.5), groundY: 99 });
  let routes = 0;
  const navigation = { navigate: async ({ goal }: Parameters<NavigationRuntime["navigate"]>[0]) => {
    routes++;
    const resolved = goal.resolve({} as never);
    assert.equal(resolved.kind, "active");
    if (resolved.kind === "active") assert.equal(resolved.isSatisfied({ feet: { x: 1, y: 100, z: -1 }, remainingScaffolds: 0, overlayId: "" }, {} as never), true);
    bot.entity.position = new Vec3(1.5, 100, -0.5);
    return { status: "completed", elapsedMs: 0 } as const;
  } } as unknown as NavigationRuntime;
  assert.equal(await leaveEndermanShelter(bot, navigation, plan, new AbortController().signal), true);
  assert.equal(routes, 1);
});
