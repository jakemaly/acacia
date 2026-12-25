import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { ActionRunner } from "../../runner/action-runner.js";
import { botFixture } from "../../test-support/bot.js";
import { observeDamageRegistry } from "../../world/watchers/damage-registry.js";
import { ReflexDriver } from "../control/driver.js";
import { attachSuffocationReflex } from "./suffocation.js";

test("only the bot's confirmed in-wall damage can admit emergency digging", async () => {
  const client = new EventEmitter();
  const bot = botFixture({ blocks: { "0,65,0": "stone" } }, {
    _client: client,
    canDigBlock: () => false,
  });
  observeDamageRegistry(bot);
  client.emit("registry_data", { id: "minecraft:damage_type", entries: [{ key: "minecraft:in_wall" }, { key: "minecraft:fall" }] });
  const driver = new ReflexDriver(bot, new ActionRunner());
  const reflex = attachSuffocationReflex(bot, driver);
  const check = async () => { bot.emit("physicsTick"); await new Promise(resolve => setImmediate(resolve)); };
  try {
    await check();
    assert.equal(driver.snapshot()[0]?.danger, null, "a nearby wall alone cannot authorize digging");
    client.emit("damage_event", { entityId: 9, sourceTypeId: 0 });
    client.emit("damage_event", { entityId: 1, sourceTypeId: 1 });
    await check();
    assert.equal(driver.snapshot()[0]?.danger, null, "other entities and damage sources cannot authorize digging");
    client.emit("damage_event", { entityId: 1, sourceTypeId: 0 });
    await check();
    assert.equal((driver.snapshot()[0]?.decision as { kind: string }).kind, "respond");
    assert.equal(driver.answered.snapshot()[0]?.failure.kind, "blocked", "an undiggable head block reports failure");
  } finally {
    await reflex[Symbol.asyncDispose]();
    await driver[Symbol.asyncDispose]();
    bot.emit("end", "test complete");
  }
  assert.equal(client.listenerCount("damage_event"), 0);
});
