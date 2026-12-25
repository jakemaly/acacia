import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../../test-support/bot.js";
import { inDefensiveContact } from "./contact.js";

test("a sword-armed attacker closing on a sprinting bot is in contact while a guard can still be ready", () => {
  const bot = botFixture();
  bot.entity.position.set(0.5, 64, 6.9);
  bot.entity.width = 0.6;
  bot.entity.height = 1.8;
  bot.world.raycast = () => null;
  const skeleton = {
    id: 4, name: "wither_skeleton", kind: "Hostile mobs", isValid: true,
    width: 0.7, height: 2.4,
    position: new Vec3(0.4, 64, 10.75),
    velocity: new Vec3(0, 0, 0),
    heldItem: { name: "stone_sword" },
    metadata: [],
  } as unknown as Bot["entity"];
  bot.entities[4] = skeleton;
  skeleton.position.z = 11.02;
  inDefensiveContact(bot, skeleton, 1000);
  skeleton.position.z = 10.75;
  assert.equal(inDefensiveContact(bot, skeleton, 1050), true);
});

test("a pinned attacker the bot walks toward is in contact only at reach", () => {
  const bot = botFixture();
  bot.entity.position.set(647.7, 64, 0.5);
  bot.entity.width = 0.6;
  bot.entity.height = 1.8;
  bot.world.raycast = () => null;
  const zombie = {
    id: 39, name: "zombie", kind: "Hostile mobs", isValid: true, width: 0.6, height: 1.95,
    position: new Vec3(652.5, 64, 0.5), velocity: new Vec3(0, 0, 0), metadata: [],
  } as unknown as Bot["entity"];
  bot.entities[39] = zombie;
  assert.equal(inDefensiveContact(bot, zombie, 1000), false);
  bot.entity.position.x = 648.2;
  assert.equal(inDefensiveContact(bot, zombie, 1050), false, "the bot's own walk is not the zombie closing");
  bot.entity.position.x = 649.4;
  assert.equal(inDefensiveContact(bot, zombie, 1100), true, "within reach");
});
