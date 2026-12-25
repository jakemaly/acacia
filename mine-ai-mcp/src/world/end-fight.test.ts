import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../test-support/bot.js";
import {
  cloudExposure,
  dragonDanger,
  incomingDragonBodies,
  incomingDragonFireballs,
  observeDragonEscape,
  perchedDragonContact,
  protectDragonBedStance,
  readDragonCloudHazards,
  readDragonClouds,
} from "./dragon-hazards.js";
import { dragonPhase, entityHealth, observedDragonLandingCenter, perchAttackCell, perchedDragonHead, perchedDragonBodyParts, trackDragonBedHead } from "./end-fight.js";

const registry = minecraftData("1.21.4");

test("an unloaded fountain does not cause repeated broad block scans", () => {
  let searches = 0;
  const bot = botFixture({ dimension: "the_end", blocks: () => null }, { findBlocks: () => { searches++; return []; } });
  for (let tick = 0; tick < 60; tick++) assert.equal(observedDragonLandingCenter(bot), null);
  assert.equal(searches, 1);
});

type Dragon = ReturnType<typeof dragonEntity>;

function dragonEntity(fields: { id?: number; position?: Vec3; velocity?: Vec3; phase?: number; health?: number } = {}) {
  return {
    id: fields.id ?? 42,
    isValid: true,
    name: "ender_dragon",
    position: fields.position ?? new Vec3(0, 68, 0),
    velocity: fields.velocity ?? new Vec3(0, 0, 0),
    yaw: 0,
    metadata: { 9: fields.health ?? 200, 16: fields.phase ?? 5 } as Record<number, unknown>,
  };
}

function cloudEntity(id: number, position: Vec3, radius: number, type = "dragon_breath") {
  return { id, isValid: true, name: "area_effect_cloud", position, metadata: { 8: radius, 10: { type } } };
}

function endBot(entities: Record<number, unknown>, feet = new Vec3(0, 64, 0)): Bot {
  return {
    registry,
    entity: { position: feet },
    entities,
    blockAt: (p: Vec3) => ({ boundingBox: p.y <= 63 ? "block" : "empty" }),
  } as unknown as Bot;
}

test("the bed head estimate follows the landing pitch before the dragon sits", () => {
  const dragon = dragonEntity({ position: new Vec3(0, 70, 0), phase: 3 });
  const bot = botFixture();
  const head = trackDragonBedHead(bot, dragon as unknown as Parameters<Bot["attack"]>[0]);
  for (let tick = 1; tick <= 10; tick++) {
    dragon.position.y = 70 - tick / 5;
    bot.emit("physicsTick");
  }
  const landing = head.position()!;
  assert.ok(Math.abs(landing.y - (69.5 - 6.5 * Math.sin(Math.PI / 18))) < 1e-6);
  assert.ok(Math.abs(landing.z - 6.5 * Math.cos(Math.PI / 18)) < 1e-6);
  dragon.metadata[16] = 4;
  assert.deepEqual(head.position(), landing);
  dragon.metadata[16] = 0;
  assert.equal(head.position(), null);
  head.dispose();
  assert.equal(bot.listenerCount("physicsTick"), 0);
});

test("1.21.4 Mineflayer dragon particle names identify breath without classifying potion clouds", () => {
  const bot = endBot({
    1: cloudEntity(1, new Vec3(2, 64, 3), 5),
    2: cloudEntity(2, new Vec3(2, 64, 3), 5, "entity_effect"),
  });
  assert.deepEqual(readDragonClouds(bot), [{ id: 1, x: 2, y: 64, z: 3, radius: 5 }]);
});

test("breath is a short cylinder: overhead and underground bodies are outside it", () => {
  const cloud = { id: 1, x: 0, y: 64, z: 0, radius: 5 };
  assert.ok(cloudExposure(cloud, { x: 0, y: 64, z: 0 }) > 0);
  assert.ok(cloudExposure(cloud, { x: 5.2, y: 64, z: 0 }) > 0);
  assert.equal(cloudExposure(cloud, { x: 5.4, y: 64, z: 0 }), 0);
  assert.equal(cloudExposure(cloud, { x: 0, y: 65, z: 0 }), 0);
  assert.equal(cloudExposure(cloud, { x: 0, y: 62, z: 0 }), 0);
  assert.ok(cloudExposure(cloud, { x: 0, y: 62, z: 0 }, 1.3) > 0, "a jump can enter a cloud above a safe landing cell");
  assert.equal(cloudExposure(cloud, { x: 0, y: 60, z: 0 }, 1.3), 0);
});

test("the multipart adapter is perch-only and never mutates the observed dragon", () => {
  const dragon = dragonEntity({ id: 50, phase: 6, health: 123 });
  const bot = { registry } as Bot;
  const observed = dragon as unknown as Parameters<Bot["attack"]>[0];
  assert.equal(dragonPhase(bot, observed), 6);
  assert.equal(entityHealth(bot, observed), 123);
  const head = perchedDragonHead(bot, observed)!;
  assert.equal(head.id, 51);
  assert.deepEqual(head.position, new Vec3(0, 67, 6.5));
  assert.deepEqual(dragon.position, new Vec3(0, 68, 0));
  dragon.metadata[16] = 0;
  assert.equal(perchedDragonHead(bot, observed), null);
});

test("fractional native perches keep the attack stance inside reach and below contact", () => {
  for (const y of [65, 65.01, 65.5, 65.99, 66]) {
    const head = new Vec3(6.25, y, -1.4);
    const cell = perchAttackCell(head);
    const feet = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
    assert.ok(feet.offset(0, 1.62, 0).distanceTo(head) < 2.7, `head at ${y} remains reachable`);
    assert.ok(feet.y + 1.8 < head.y - 1, `body at ${y} stays below the inflated head box`);
  }
});

test("breath escape must not finish in a perched dragon's wings", () => {
  const bot = endBot({ 42: dragonEntity({ phase: 5 }) });
  assert.equal(perchedDragonContact(bot, new Vec3(4.5, 65, 0)), true);
  assert.equal(perchedDragonContact(bot, new Vec3(4.5, 64, 0)), false);
  assert.equal(perchedDragonContact(bot, new Vec3(20, 65, 0)), false);
});

test("escape search freezes the moving dragon geometry and revises the next question", () => {
  const dragon = dragonEntity({ phase: 3 });
  const bot = { registry, game: { dimension: "the_end" }, entities: { 42: dragon }, blockAt: () => null, findBlocks: () => [] } as unknown as Bot;
  const feet = new Vec3(0, 64, 0);
  const landing = observeDragonEscape(bot);
  assert.equal(landing.clearAt(feet), false);
  assert.equal(observeDragonEscape(bot).revision, landing.revision);
  dragon.position.y = 95;
  const high = observeDragonEscape(bot);
  assert.notEqual(high.revision, landing.revision);
  assert.equal(high.clearAt(feet), true);
  assert.equal(landing.clearAt(feet), false, "a running search must retain its original question");
  dragon.position.y = 68;
  dragon.metadata[16] = 5;
  const perched = observeDragonEscape(bot);
  assert.notEqual(perched.revision, landing.revision);
  assert.equal(perched.clearAt(feet), true, "a low stance becomes available when the dragon settles");
});

test("a turning landing keeps the observed fountain unsafe until touchdown, while its low preparation remains usable", () => {
  const dragon = dragonEntity({ phase: 3,
    position: new Vec3(6.3562760472, 77.4175431549, -3.9749171007),
    velocity: new Vec3(-0.0435, -0.146, 0.010875),
  });
  const blocks: Record<string, string> = {};
  for (const y of [64, 65, 66, 67]) blocks[`0,${y},0`] = "bedrock";
  for (const [x,z] of [[3,0],[-3,0],[0,3],[0,-3]]) blocks[`${x},64,${z}`] = "bedrock";
  const bot = botFixture({ dimension: "the_end", blocks, entities: {42:dragon},
    position: new Vec3(-1.5005339895, 65, 3.5410921273),
  });
  let searches = 0;
  bot.findBlocks = () => { searches++; return [new Vec3(0,64,0)]; };
  for (const [x,y,z] of [[6.356,77.418,-3.975],[5.899,76.946,-3.881],[3.206,68.741,-2.180]]) {
    dragon.position.set(x!,y!,z!);
    const geometry = observeDragonEscape(bot);
    assert.equal(incomingDragonBodies(bot).length, 1, "the escape owner must keep moving until clear");
    assert.equal(geometry.clearAt(new Vec3(-1.7,65,2.7)), false, "the original premature arrival is still under the landing");
    assert.equal(geometry.clearAt(new Vec3(-13,65,2.7)), true);
    assert.equal(geometry.clearAt(new Vec3(6.5,61,0.5)), true, "do not block low head preparation");
    assert.equal(geometry.contactAt(bot.entity.position), false, "future landing must not prohibit every adjacent escape step");
  }
  assert.equal(searches, 0, "discover and reuse the native centre without scanning the wider island");
  const bed = new AbortController();
  let verifiedStance = true;
  let trackedHead: Vec3 | null = null;
  protectDragonBedStance(bot, { dragon: bot.entities[42]!, verified: () => verifiedStance, head: () => trackedHead }, bed.signal);
  assert.equal(dragonDanger(bot), true, "a nearby dragon with unknown hitbox height interrupts the stance");
  dragon.position.set(3.206, 70.741, -2.180);
  trackedHead = new Vec3(4, 71, -3);
  assert.equal(dragonDanger(bot), false, "the body can stay below both the wing and the neck damage box");
  trackedHead = new Vec3(4, 69, -3);
  assert.equal(dragonDanger(bot), true, "a low neck may threaten the same stance under the wings");
  trackedHead = new Vec3(4, 71, -3);
  dragon.position.set(3.206, 68.741, -2.180);
  assert.equal(dragonDanger(bot), true, "a low wing may threaten the same stance below the neck");
  dragon.position.set(6.356, 95, -3.975);
  assert.equal(dragonDanger(bot), false, "the verified stance can hold against the fountain forecast alone");
  assert.equal(observeDragonEscape(bot).clearAt(bot.entity.position), false, "navigation still avoids the projected landing");
  bot.entities[88] = cloudEntity(88, bot.entity.position.clone(), 5) as unknown as Bot["entity"];
  assert.equal(dragonDanger(bot), true, "breath still interrupts the waiting stance");
  delete bot.entities[88];
  verifiedStance = false;
  assert.equal(dragonDanger(bot), true, "losing the verified stance restores the forecast danger");
  verifiedStance = true;
  bed.abort();
  assert.equal(dragonDanger(bot), true, "the exemption ends with the bed action");
  dragon.position.set(0.37,68.44,-0.08);
  dragon.metadata[16] = 6;
  assert.equal(observeDragonEscape(bot).clearAt(new Vec3(0.5,64,6.5)), true, "observed settled contact permits the actual low strike stance");
});

test("a newly launched dragon fireball is predicted using acceleration, with receding and side passes excluded", () => {
  const projectile = {
    id: 7,
    isValid: true,
    name: "dragon_fireball",
    position: new Vec3(0, 64.9, -30),
    velocity: new Vec3(0, 0, 0.1),
  };
  const bot = endBot({ 7: projectile });
  assert.equal(incomingDragonFireballs(bot).length, 1);
  projectile.velocity = new Vec3(0, 0, -0.1);
  assert.equal(incomingDragonFireballs(bot).length, 0);
  projectile.velocity = new Vec3(0, 0, 0.1);
  projectile.position.x = 8;
  assert.equal(incomingDragonFireballs(bot).length, 0);
});

test("a low charge is detected before contact, while a high flyover stays clear", () => {
  const dragon: Dragon = dragonEntity({ position: new Vec3(0, 68, -40), velocity: new Vec3(0, 0, 1), phase: 8 });
  const bot = endBot({ 42: dragon });
  assert.equal(incomingDragonBodies(bot).length, 1);
  dragon.position.y = 90;
  assert.equal(incomingDragonBodies(bot).length, 0);
  dragon.position.y = 68;
  dragon.metadata[16] = 5;
  assert.equal(incomingDragonBodies(bot).length, 0, "perched contact uses its own part geometry");
});

test("the observed roar warns of breath before any cloud exists and remains unsafe across warmup", () => {
  const dragon = dragonEntity({ phase: 6 });
  const bot = endBot({ 42: dragon }, new Vec3(0, 64, 9));
  assert.equal(dragonDanger(bot), false, "scanning is not yet a committed breath");
  dragon.metadata[16] = 7;
  assert.equal(readDragonClouds(bot).length, 0);
  assert.equal(dragonDanger(bot), true, "roar must start escape before the cloud exists");
  const warning = observeDragonEscape(bot);
  assert.equal(warning.clearAt(bot.entity.position), false);
  assert.equal(warning.clearAt(new Vec3(0, 62, 9)), true, "the entire body can fit below the predicted cloud");
  assert.equal(warning.clearAt(new Vec3(20, 64, 9)), true);
  dragon.metadata[16] = 5;
  assert.equal(dragonDanger(bot), true, "the phase transition must not release escape during cloud warmup");
  bot.entity.position.z = 2;
  assert.equal(dragonDanger(bot), true, "the estimate includes head-position uncertainty");
  Object.assign(bot.entities, { 43: cloudEntity(43, new Vec3(0, 64, 9), 5) });
  assert.equal(dragonDanger(bot), false, "an observed cloud replaces the estimate rather than duplicating it");
  delete bot.entities[43];
  bot.entity.position.z = 9;

  dragon.metadata[16] = 6;
  assert.equal(dragonDanger(bot), false);
  assert.equal(warning.clearAt(bot.entity.position), false, "running searches retain their hazard snapshot");
});

test("native fireball growth keeps one planned radius while perched clouds keep head reach", () => {
  const cloud = cloudEntity(1, new Vec3(0, 64, 0), 3);
  const bot = endBot({ 1: cloud });
  const growth = Math.fround(4 / 600);
  for (let tick = 0; tick < 600; tick++) {
    assert.equal(readDragonCloudHazards(bot)[0]!.radius, 7);
    assert.equal(readDragonClouds(bot)[0]!.radius, cloud.metadata[8]);
    cloud.metadata[8] = Math.fround(cloud.metadata[8] + growth);
  }
  cloud.metadata[8] = 5;
  assert.equal(readDragonCloudHazards(bot)[0]!.radius, 5);
});


test("perched body adapters preserve native IDs and orthogonal wing geometry", () => {
  const dragon = dragonEntity({ phase: 6 });
  dragon.yaw = Math.PI / 4;
  const bot = endBot({ 42: dragon });
  const parts = perchedDragonBodyParts(bot, dragon as unknown as Bot["entity"]);
  assert.deepEqual(parts.map(p => p.id), [44, 45, 49, 50]);
  const [neck, body, wing] = parts;
  assert.equal(neck!.width, 3);
  assert.equal(body!.width, 5);
  assert.ok(Math.abs(wing!.position.minus(dragon.position).dot(new Vec3(Math.sin(dragon.yaw), 0, Math.cos(dragon.yaw)))) < 1e-10);
  assert.equal(dragon.name, "ender_dragon");
  dragon.metadata[16] = 3;
  assert.deepEqual(perchedDragonBodyParts(bot, dragon as unknown as Bot["entity"]), []);
});
