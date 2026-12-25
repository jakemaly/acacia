import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import { observeProjectileDefence } from "./shield-facing.js";
import { CombatPerception, isWindingUp } from "../perception/combat/observations.js";

const charging = () => { const m: unknown[] = []; m[16] = 1; return m; };
const drawing = () => { const m: unknown[] = []; m[8] = 1; return m; };

function shooterFixture(name: string, held: string | null, metadata: unknown[]) {
  const bot = botFixture();
  bot._client = new EventEmitter() as Bot["_client"];
  bot.entity.position.set(0, 64, 0);
  bot.entity.width = 0.6;
  bot.entity.height = 1.8;
  bot.world.raycast = () => null;
  const shooter = {
    id: 21, name, kind: "Hostile mobs", isValid: true,
    width: 0.6, height: 1.8, eyeHeight: 1.6,
    position: new Vec3(0, 64, 9),
    velocity: new Vec3(0, 0, 0),
    yaw: 0, headYaw: 0, pitch: 0,
    heldItem: held ? { name: held } : null,
    metadata,
  } as unknown as Bot["entity"];
  bot.entities[21] = shooter;
  return { bot, shooter };
}

test("a charging blaze raises the same projectile defence a drawing skeleton does", () => {
  const blaze = shooterFixture("blaze", null, charging());
  assert.equal(isWindingUp(blaze.bot, blaze.shooter), true, "perception sees the charge");
  assert.notEqual(
    observeProjectileDefence(blaze.bot, 0, 1000), null,
    "the guard trigger sees the same charge, because it asks perception rather than for a bow",
  );

  const skeleton = shooterFixture("skeleton", "bow", drawing());
  assert.notEqual(
    observeProjectileDefence(skeleton.bot, 0, 1000), null,
    "a drawn bow does raise the defence",
  );
});

test("only a freshly observed, safely unexpired fire resistance effect suppresses the blaze fire guard", () => {
  const { bot, shooter } = shooterFixture("blaze", null, charging());
  using perception = new CombatPerception(bot);
  assert.ok(perception);
  const effectId = bot.registry.effectsByName.FireResistance!.id;
  const apply = (duration: number) => {
    const effect = { id: effectId, amplifier: 0, duration };
    bot.entity.effects[effectId] = effect;
    bot.emit("entityEffect", bot.entity, effect);
  };
  assert.ok(observeProjectileDefence(bot));
  apply(3600);
  assert.equal(observeProjectileDefence(bot), null, "a blaze charge alone does not stop protected movement");
  assert.equal(isWindingUp(bot, shooter), true, "physical charge evidence remains available");
  apply(100);
  assert.ok(observeProjectileDefence(bot), "near expiry restores the guard");
  delete bot.entity.effects[effectId];
  assert.ok(observeProjectileDefence(bot), "a removed effect cannot suppress guard");
});

test("fire resistance never suppresses a skeleton windup mixed with a charging blaze", () => {
  const { bot } = shooterFixture("blaze", null, charging());
  const skeleton = shooterFixture("skeleton", "bow", drawing()).shooter;
  skeleton.id = 22;
  bot.entities[22] = skeleton;
  using perception = new CombatPerception(bot);
  assert.ok(perception);
  const effectId = bot.registry.effectsByName.FireResistance!.id;
  const effect = { id: effectId, amplifier: 0, duration: 3600 };
  bot.entity.effects[effectId] = effect;
  bot.emit("entityEffect", bot.entity, effect);
  const defence = observeProjectileDefence(bot);
  assert.ok(defence);
  assert.deepEqual(defence.windingUp.map(entity => entity.name), ["skeleton"]);
});

test("protected fireballs are ignored while incoming arrows remain guarded", () => {
  const { bot, shooter } = shooterFixture("blaze", null, []);
  shooter.isValid = false;
  const ball = { ...shooter, id: 30, name: "small_fireball", isValid: true,
    position: new Vec3(0, 65, 4), velocity: new Vec3(0, 0, -0.5) } as Bot["entity"];
  bot.entities[30] = ball;
  using perception = new CombatPerception(bot);
  assert.ok(perception);
  assert.ok(observeProjectileDefence(bot), "unprotected incoming fireball requires guard");
  const id = bot.registry.effectsByName.FireResistance!.id;
  const effect = { id, amplifier: 0, duration: 3600 };
  bot.entity.effects[id] = effect;
  bot.emit("entityEffect", bot.entity, effect);
  assert.equal(observeProjectileDefence(bot), null, "protected fireball alone does not require guard");
  const arrow = { ...ball, id: 31, name: "arrow", metadata: [], position: new Vec3(0, 65, 4) } as unknown as Bot["entity"];
  bot.entities[31] = arrow;
  const defence = observeProjectileDefence(bot);
  assert.ok(defence);
  assert.deepEqual(defence.projectiles.map(({ entity }) => entity.name), ["arrow"]);
  bot.emit("respawn");
  assert.ok(observeProjectileDefence(bot)?.projectiles.some(({ entity }) => entity.name === "small_fireball"),
    "a player transition invalidates protection until another own effect packet");
});

test("effect protection expires conservatively even if Mineflayer keeps the original duration", async () => {
  const { bot } = shooterFixture("blaze", null, charging());
  using perception = new CombatPerception(bot);
  assert.ok(perception);
  const id = bot.registry.effectsByName.FireResistance!.id;
  const effect = { id, amplifier: 0, duration: 201 };
  bot.entity.effects[id] = effect;
  bot.emit("entityEffect", bot.entity, effect);
  assert.equal(observeProjectileDefence(bot), null);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(bot.entity.effects[id]?.duration, 201, "Mineflayer's packet duration has not ticked down");
  assert.ok(observeProjectileDefence(bot), "guard resumes before the stated effect expiry");
});
