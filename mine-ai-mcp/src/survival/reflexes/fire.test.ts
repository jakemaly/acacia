import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { ActionRunner } from "../../runner/action-runner.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import { botFixture } from "../../test-support/bot.js";
import { ReflexDriver } from "../control/driver.js";
import { attachFireReflex } from "./fire.js";
import { decideFireResponse } from "../policy/environment.js";

test("fire response selection replays from the observed escape availability", () => {
  const recorded = JSON.parse(
    JSON.stringify({
      reason: "contact",
      advancing: false,
      inLava: false,
      inFire: false,
      burning: true,
      escapeAvailable: false,
    }),
  );
  assert.equal(decideFireResponse(recorded).kind, "stand_down");
  assert.equal(decideFireResponse({ ...recorded, escapeAvailable: true }).kind, "respond");
  assert.equal(decideFireResponse({ ...recorded, inLava: true }).kind, "respond");
  assert.equal(
    decideFireResponse({ ...recorded, inFire: true }).kind,
    "respond",
    "active fire cannot be mistaken for residual burning",
  );
});

test("burning with no reachable water does not lock a Nether fight out of the body", async () => {
  const bot = Object.assign(new EventEmitter(), {
    health: 20,
    entity: { position: new Vec3(0.5, 64, 0.5), metadata: [1], isInLava: false },
    registry: { entitiesByName: { player: { metadataKeys: ["shared_flags"] } } },
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
  }) as unknown as Bot;
  const runner = new ActionRunner();
  let release!: () => void;
  let cancelled = false;
  const claim = runner.claim("hostile_reflex", "fight", async (signal) => {
    signal.addEventListener("abort", () => {
      cancelled = true;
    });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { value: undefined, continuation: { kind: "return" as const, reason: null } };
  });
  if (claim.kind !== "claimed") throw new Error("Expected claim");
  await Promise.resolve();
  await using resources = new AsyncDisposableStack();
  const driver = resources.use(new ReflexDriver(bot, runner));
  resources.use(attachFireReflex(bot, driver, new MemoryWorld()));
  for (let tick = 0; tick < 5; tick++) bot.emit("physicsTick");
  assert.equal(cancelled, false);
  assert.equal(runner.status().activeAction?.action, "hostile_reflex");
  release();
  await claim.outcome;
});

test("a body in lava with no reachable bank keeps swimming until it is out", async () => {
  const controls: Record<string, boolean> = {};
  const bot = botFixture(
    {},
    {
      stopDigging() {},
      deactivateItem() {},
      clearControlStates() {
        for (const control of Object.keys(controls)) controls[control] = false;
      },
      setControlState(control: string, state: boolean) {
        controls[control] = state;
      },
    },
  );
  Object.assign(bot.entity, { isInLava: true, onGround: false });
  const runner = new ActionRunner();
  await using resources = new AsyncDisposableStack();
  const driver = resources.use(new ReflexDriver(bot, runner));
  resources.use(attachFireReflex(bot, driver, new MemoryWorld()));
  const tick = async () => {
    bot.emit("physicsTick");
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  for (let ticks = 0; ticks < 100; ticks++) await tick();
  assert.equal(runner.status().activeAction?.action, "fire_reflex");
  assert.equal(controls.jump, true);
  assert.equal(driver.answered.snapshot().length, 0);
  Object.assign(bot.entity, { isInLava: false, onGround: true });
  for (let ticks = 0; ticks < 5; ticks++) await tick();
  assert.equal(runner.status().activeAction, null);
  assert.equal(controls.jump, false);
});

for (const crosses of [true, false]) test(`blocked fire escape at an active End portal ${crosses ? "allows an in-flight crossing to resume" : "still returns without an observed crossing"}`, async () => {
  const bot = botFixture(
    { position: { x: 0.5, y: 62.7, z: 0.5 }, blocks: { "0,64,0": "end_portal" } },
    { stopDigging() {}, deactivateItem() {}, clearControlStates() {} },
  );
  Object.assign(bot.entity, { isInLava: true, onGround: false });
  const runner = new ActionRunner();
  await using resources = new AsyncDisposableStack();
  const driver = resources.use(new ReflexDriver(bot, runner));
  resources.use(attachFireReflex(bot, driver, new MemoryWorld()));
  for (let tick = 0; tick < 5; tick++) bot.emit("physicsTick");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(runner.status().activeAction?.action, "fire_reflex");
  if (crosses) {
    bot.game.dimension = "the_end";
    runner.dimensionChanged("overworld", "the_end");
    bot.emit("game");
    bot.emit("forcedMove");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(driver.answered.snapshot().length, 0);
  } else {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(driver.answered.snapshot()[0]?.failure.kind, "no_escape");
  }
  assert.equal(runner.status().activeAction, null);
});
