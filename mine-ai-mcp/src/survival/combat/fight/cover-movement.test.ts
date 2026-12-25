import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { deferred } from "../../../test-support/async.js";
import { botFixture } from "../../../test-support/bot.js";
import { meleeImminent } from "../../perception/combat/observations.js";
import { CoverFight } from "./cover.js";
import type { FightMovement } from "./movement.js";
import type { FightScene } from "./scene.js";
import type { FightWeapons } from "./weapons.js";

const hostile = (id: number, name: string, x: number, weapon: string) => ({
  id, name, kind: "Hostile mobs", isValid: true, height: 2, width: 0.6,
  position: new Vec3(x, 64, 0.5), heldItem: { name: weapon }, metadata: [],
}) as unknown as Bot["entity"];

function coverRoute(keepPosition = false) {
  const skeleton = hostile(5, "skeleton", 3.5, "bow");
  const wither = hostile(9, "wither_skeleton", 7.5, "stone_sword");
  const bot = botFixture({ entities: { 5: skeleton, 9: wither }, groundY: 63 }, { usingHeldItem: true });
  const stop = new AbortController();
  const route = deferred<{ stopSignal?: AbortSignal; arrive: () => void }>();
  const nextRoute = deferred<{ stopSignal?: AbortSignal; arrive: () => void }>();
  const phases: string[] = [];
  const facing: number[] = [];
  const rejected: string[] = [];
  let invalidations = 0;
  let walks = 0;
  let defenses = 0;
  const cell = new Vec3(0, 64, 2);
  const position = {
    plan: keepPosition ? { protected: cell } : null,
    at: () => true, extinguishFireAt: async () => "clear", findAttackOpening() {},
    rejectCover: (reason: string) => { rejected.push(reason); position.plan = null; },
    move: async (_cell: Vec3, _signal: AbortSignal, _footing: unknown, stopSignal?: AbortSignal) => {
      const result = deferred<string | null>();
      (walks++ === 0 ? route : nextRoute).resolve({ stopSignal, arrive: () => result.resolve(null) });
      stopSignal?.addEventListener("abort", () => result.resolve(String(stopSignal.reason)), { once: true });
      return result.promise;
    },
  };
  const scene = {
    bot, target: skeleton, responseRequired: new AbortController(), attacks: 0, elapsedTicks: 0, settled: () => false,
    reportDecision() {},
    protectedProgress: { enter: () => ({ exhausted: false }), leave() {} },
    execution: { run: async (phase: string, effect: () => Promise<unknown>) => { phases.push(phase); return effect(); },
      progress: { snapshot: () => ({ confirmedDefensiveHits: 0 }) } },
    perception: { read: () => [skeleton, wither].map((entity) => ({
      entity, distance: bot.entity.position.distanceTo(entity.position), meleeImminent: meleeImminent(bot, entity),
    })) },
    position,
  } as unknown as FightScene;
  const weapons = {
    currentLoadout: () => ({ shield: {} }), raiseGuard: async () => {},
    defendContact: async () => { defenses++; return true; },
    face: async (entity: Bot["entity"]) => { facing.push(entity.id); },
    itemUse: { shieldRaised: true, invalidateShield: () => { invalidations++; } },
  } as unknown as FightWeapons;
  const cover = new CoverFight(scene, weapons, { footing: {} } as FightMovement);
  if (keepPosition) Object.assign(cover, { positionFacts: () => ({
    protected: true, atProtection: false, hurt: false, canAttack: false,
    attackExposed: false, canDefendHere: false, threatIds: [], projectileIds: [], targetWindingUp: false,
  }) });
  return { bot, wither, facing, invalidations: () => invalidations, stop, route: route.promise,
    walk: () => cover.moveWithinCover(cell, stop.signal),
    keep: () => cover.keepPosition(stop.signal), nextRoute: nextRoute.promise, phases, rejected,
    defenses: () => defenses, tick: () => { scene.elapsedTicks++; bot.emit("physicsTick"); } };
}

test("a wither skeleton entering fresh melee warning interrupts cover movement and receives the raised guard", async () => {
  const f = coverRoute();
  const walking = f.walk();
  const route = await f.route;
  f.wither.position.x = 4.5;
  f.bot.emit("physicsTick");

  assert.equal(route.stopSignal?.aborted, true);
  assert.deepEqual(f.facing, [9]);
  assert.deepEqual(await walking, { kind: "contact" });
  assert.equal(f.stop.signal.aborted, false);
  assert.equal(f.invalidations(), 0);
  assert.equal(f.bot.listenerCount("physicsTick"), 0);
});

test("a close ranged quarry and a distant wither skeleton leave a normal cover route available", async () => {
  const f = coverRoute();
  const walking = f.walk();
  const route = await f.route;
  f.bot.emit("physicsTick");
  assert.equal(route.stopSignal?.aborted ?? false, false);
  assert.deepEqual(f.facing, []);
  route.arrive();
  assert.deepEqual(await walking, { kind: "arrived" });
  assert.equal(f.bot.listenerCount("physicsTick"), 0);
});

test("cover stops once for one melee window and returns after the attacker clears", async () => {
  const f = coverRoute(true);
  const walking = f.keep();
  await f.route;
  f.wither.position.x = 4.5;
  f.tick();
  assert.deepEqual(await walking, { kind: "continue" });
  for (let tick = 0; tick < 3; tick++) {
    f.tick();
    assert.deepEqual(await f.keep(), { kind: "continue" });
  }
  assert.deepEqual(f.phases, ["return"]);
  assert.ok(f.defenses() >= 3);

  f.wither.position.x = 7.5;
  const clearObservation = f.keep();
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.tick();
  assert.deepEqual(await clearObservation, { kind: "continue" });
  f.tick();
  const retried = f.keep();
  (await f.nextRoute).arrive();
  assert.deepEqual(await retried, { kind: "continue" });
  assert.deepEqual(f.phases, ["return", "return"]);
});

test("persistent melee warning without confirmed damage releases the cover plan", async () => {
  const f = coverRoute(true);
  const walking = f.keep();
  await f.route;
  f.wither.position.x = 4.5;
  f.tick();
  assert.deepEqual(await walking, { kind: "continue" });
  for (let tick = 0; tick < 41; tick++) f.tick();

  assert.deepEqual(await f.keep(), { kind: "proceed" });
  assert.equal(f.rejected.length, 1);
  assert.deepEqual(f.phases, ["return"]);
});
