import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import { duringRecovery } from "./recovery.js";

test("a new large fireball interrupts recovery only after the old owner can release", async () => {
  const ball = { id: 7, name: "fireball", isValid: true, position: new Vec3(8, 65, 0), velocity: new Vec3(1, 0, 0) };
  const bot = botFixture({ entities: { 7: ball } });
  const listeners = bot.listenerCount("physicsTick");
  let released = false;
  const result = await duringRecovery(bot, new AbortController().signal, () => true, async signal => {
    bot.emit("physicsTick");
    assert.equal(signal.aborted, false);
    ball.velocity.x = -1;
    bot.emit("physicsTick");
    try { signal.throwIfAborted(); }
    finally { await Promise.resolve(); released = true; }
  });
  assert.equal(result, undefined);
  assert.ok(released);
  assert.equal(bot.listenerCount("physicsTick"), listeners);
});

test("recovery respects a withheld response, parent cancellation and unrelated errors", async () => {
  const bot = botFixture({ entities: { 1: { id: 1, name: "fireball", isValid: true,
    position: new Vec3(8, 65, 0), velocity: new Vec3(-1, 0, 0) } } });
  const controller = new AbortController();
  assert.equal(await duringRecovery(bot, controller.signal, () => false, async signal => {
    bot.emit("physicsTick");
    signal.throwIfAborted();
    return "ok";
  }), "ok");
  await assert.rejects(duringRecovery(bot, controller.signal, () => true, async () => { throw new Error("transport"); }), /transport/);
  await assert.rejects(duringRecovery(bot, controller.signal, () => true, async () => {
    bot.emit("physicsTick");
    controller.abort(new Error("shutdown"));
  }), /shutdown/);
});
