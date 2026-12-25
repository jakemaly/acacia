import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../../test-support/bot.js";
import { flatWorld } from "../../../test-support/navigation.js";
import { guardedStrideTarget, safeGuardedStride } from "./guard-stride.js";

test("the shield can face a live shot while the feet advance sideways toward the quarry", () => {
  const from = new Vec3(0.5, 63, 0.5);
  const bot = botFixture({ position: from, entities: { 8: {
    id: 8, name: "arrow", isValid: true, position: from.offset(0, 1.3, 4),
    velocity: new Vec3(0, 0, -1), metadata: [],
  } } });
  const world = flatWorld();
  const quarry = from.offset(5, 0, 0);
  const facing = from.offset(0, 1.62, 1);
  const choice = guardedStrideTarget(bot, world, quarry, facing);
  assert.ok(choice && choice.advance > 0.6);
  assert.equal(choice.exposedMoving, 0);
  for (let z = -2; z <= 2; z++) world.load({ x: 1, y: 62, z }, { stateId: 0 });
  assert.equal(guardedStrideTarget(bot, world, quarry, facing), null, "never strafe the shield off a ledge");
});

test("a guarded stride cannot enter a Blaze shot from behind just because it misses the stationary body", () => {
  const from = new Vec3(0.5, 63, 0.5);
  const bot = botFixture({ position: from, entities: { 8: {
    id: 8, name: "small_fireball", isValid: true, position: from.offset(0.85, 1.2, -4),
    velocity: new Vec3(0, 0, 0.1), metadata: [],
  } } });
  const world = flatWorld();
  const facing = from.offset(0, 1.62, 1);
  assert.equal(safeGuardedStride(bot, world, from.offset(0.65, 0, 0), facing), false);
  assert.equal(safeGuardedStride(bot, world, from.offset(-0.65, 0, 0), facing), true);
});

test("strafe can dodge the rear arrow without exposing the front one", () => {
  const from = new Vec3(0.5, 63, 0.5);
  const front = {
    id: 8, name: "arrow", isValid: true, position: from.offset(0, 1.3, 4),
    velocity: new Vec3(0, 0, -1), metadata: [],
  };
  const rear = { ...front, id: 9, position: from.offset(-0.48, 2, -6), velocity: new Vec3(0, 0, 0.65) };
  const bot = botFixture({ position: from, entities: { 8: front, 9: rear } });
  for (const vanillaSlowdown of [false, true]) {
    bot.physics.itemUseSlowdown = vanillaSlowdown;
    const choice = guardedStrideTarget(bot, flatWorld(), from.offset(5, 0, 0), from.offset(0, 1.62, 1));
    assert.ok(choice);
    assert.equal(choice.exposedAtRest, 1);
    assert.equal(choice.exposedMoving, 0);
    assert.ok(choice.target.x > from.x);
  }
});
