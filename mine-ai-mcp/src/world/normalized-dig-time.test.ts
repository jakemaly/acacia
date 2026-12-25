import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { botFixture, registry } from "../test-support/bot.js";
import { blockNamed } from "../test-support/world.js";
import { Vec3 } from "vec3";
import { installNormalizedDigTime } from "./normalized-dig-time.js";

const Item = (createRequire(import.meta.url)("prismarine-item") as typeof import("prismarine-item").default)("1.21.4");
function componentItem(name: string, enchantment: string, level: number) {
  const item = Item.fromNotch({ itemCount: 1, itemId: registry.itemsByName[name]!.id,
    components: [{ type: "enchantments", data: { enchantments: [{ id: registry.enchantmentsByName[enchantment]!.id, level }] } }],
    removeComponents: [] });
  assert.ok(item);
  return item;
}

test("runtime dig timing normalizes real component objects for the tool and aqua-affinity helmet", () => {
  const bot = botFixture();
  const shovel = componentItem("diamond_shovel", "efficiency", 3);
  const helmet = componentItem("diamond_helmet", "aqua_affinity", 1);
  bot.heldItem = shovel;
  bot.inventory.slots[bot.getEquipmentDestSlot("head")] = helmet;
  Reflect.set(bot, "_getBlockAtEyeLevel", () => ({ name: "water" }));
  const block = blockNamed("gravel", new Vec3(1, 64, 0));
  const restore = installNormalizedDigTime(bot);
  try {
    const expected = block.digTime(shovel.type, false, true, false,
      [{ name: "efficiency", lvl: 3 }, { name: "aqua_affinity", lvl: 1 }], bot.entity.effects);
    assert.equal(bot.digTime(block), expected);
    assert.ok(expected < block.digTime(shovel.type, false, true, false, [{ name: "efficiency", lvl: 3 }], bot.entity.effects),
      "The helmet must preserve Aqua Affinity underwater.");
    const fortuneShovel = componentItem("diamond_shovel", "fortune", 3);
    bot.heldItem = fortuneShovel;
    assert.equal(bot.digTime(block), block.digTime(fortuneShovel.type, false, true, false,
      [{ name: "fortune", lvl: 3 }, { name: "aqua_affinity", lvl: 1 }], bot.entity.effects));
  } finally { restore(); }
});

test("legacy enchantment lists and vanilla creative, airborne, water and effect inputs stay intact", () => {
  const bot = botFixture();
  const shovel = componentItem("diamond_shovel", "efficiency", 2);
  Object.defineProperty(shovel, "enchants", { value: [{ name: "efficiency", lvl: 2 }] });
  bot.heldItem = shovel;
  Reflect.set(bot, "_getBlockAtEyeLevel", () => ({ name: "flowing_water" }));
  Reflect.set(bot.entity, "onGround", false);
  const block = blockNamed("gravel", new Vec3(1, 64, 0));
  const restore = installNormalizedDigTime(bot);
  try {
    assert.equal(bot.digTime(block), block.digTime(shovel.type, false, true, true,
      [{ name: "efficiency", lvl: 2 }], bot.entity.effects));
    bot.game.gameMode = "creative";
    assert.equal(bot.digTime(block), 0);
  } finally { restore(); }
});

test("each connection installs its own dig timing and restores its original implementation", () => {
  for (let connection = 0; connection < 2; connection++) {
    const bot = botFixture();
    const native = () => 123;
    bot.digTime = native;
    Reflect.set(bot, "_getBlockAtEyeLevel", () => null);
    const restore = installNormalizedDigTime(bot);
    assert.notEqual(bot.digTime, native);
    assert.ok(bot.digTime(blockNamed("stone", new Vec3(1, 64, 0))) > 0);
    restore();
    assert.equal(bot.digTime, native);
  }
});
