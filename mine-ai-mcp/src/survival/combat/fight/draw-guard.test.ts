import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture, type FakeBot } from "../../../test-support/bot.js";
import { worldOf } from "../../../test-support/world.js";
import { FightWeapons } from "./weapons.js";
import type { FightScene } from "./scene.js";
import { meleeImminent } from "../../perception/combat/observations.js";
import type { CombatPositionPlan } from "../../positioning/combat/geometry.js";

const air = worldOf({});
const stone = worldOf({}, { groundY: 1_000 });
const tunnel = (cell: Vec3) =>
  (cell.y >= -60 && cell.y <= -58 && cell.z >= -3 && cell.z <= 3 ? air : stone)(cell);

const mob = (id: number, name: string, position: Vec3, held: string | null) => ({
  id, name, kind: "Hostile mobs", type: "hostile", isValid: true, position, velocity: new Vec3(0, 0, 0),
  width: 0.6, height: name === "skeleton" ? 1.99 : 1.95, metadata: [], heldItem: held ? { name: held } : null,
});

function caveScene(zombieX: number, holdAgainstZombie = false, plan: CombatPositionPlan | null = null) {
  const skeleton = mob(24, "skeleton", new Vec3(220.9, -60, 3.3), "bow");
  const zombie = mob(26, "zombie", new Vec3(zombieX, -60, 0.5), null);
  const bot = botFixture({
    position: new Vec3(209.3, -60, 1.39),
    blocks: tunnel,
    items: [{ name: "iron_sword", count: 1 }, { name: "bow", count: 1 }, { name: "arrow", count: 31 }],
    slots: { 45: { name: "shield", type: 0 } },
    entities: { 24: skeleton, 26: zombie },
  });
  bot.inventory.slots[45]!.type = bot.registry.itemsByName.shield!.id;
  bot.health = 14;
  const decisions: { boundary?: string; stage?: string }[] = [];
  const target = holdAgainstZombie ? zombie : skeleton;
  const scene = {
    bot, target, requestedTarget: target, dead: new Set<number>(), movement: holdAgainstZombie ? "hold" : "pursue",
    request: {},
    position: { plan }, signal: new AbortController().signal, settled: () => false,
    policy: { combat: { melee: true, bow: true, shield: true } },
    perception: {
      resolvedIds: new Set<number>(), attackerIds: new Set([26]),
      read: () => [skeleton, zombie].map((entity) => ({
        id: entity.id, entity, firstShotInTicks: null, meleeImminent: meleeImminent(bot, entity as never),
      })),
    },
    execution: { run: async (_phase: string, effect: () => Promise<unknown>) => effect() },
    reportDecision: (event: { evidence?: { boundary?: string; stage?: string } }) => {
      if (event.evidence) decisions.push(event.evidence);
    },
  } as unknown as FightScene;
  const weapons = new FightWeapons(scene, { recoverFooting: async () => {}, returnToCover: () => false });
  return { bot, zombie, weapons, decisions };
}

test("a sword and raised shield, not a bow draw, answer a skeleton while a zombie closes", () => {
  const { weapons } = caveScene(212.7);
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "melee");
  assert.equal(loadout.weapon?.name, "iron_sword");
  assert.equal(loadout.shield?.name, "shield");

  assert.equal(caveScene(216.8).weapons.currentLoadout().kind, "bow");
});

test("a held fight keeps the sword and shield when its own quarry can close during a draw", () => {
  const { weapons } = caveScene(212.7, true);
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "melee");
  assert.equal(loadout.weapon?.name, "iron_sword");
  assert.equal(loadout.shield?.name, "shield");
});

test("a prepared firing position still permits the bow with a nearby quarry", () => {
  const { weapons } = caveScene(212.7, true, {
    protected: new Vec3(208, -60, 1), fighting: new Vec3(209, -60, 1),
    corner: new Vec3(210, -60, 1), entrance: new Vec3(209, -60, 1), placements: [],
  });
  assert.equal(weapons.currentLoadout().kind, "bow");
});

test("a quarry that closes after loadout selection prevents lowering the shield to draw", async () => {
  const { zombie, weapons, decisions } = caveScene(216.8, true);
  const loadout = weapons.currentLoadout();
  assert.equal(loadout.kind, "bow");
  zombie.position.x = 212.7;
  assert.equal(await weapons.shoot(loadout.shield), "melee_imminent");
  assert.ok(!decisions.some(({ stage }) => stage === "shield_lowered" || stage === "bow_draw_started"));
});

async function assertCancelledDraw(holdAgainstZombie: boolean) {
  const { bot, zombie, weapons, decisions } = caveScene(216.8, holdAgainstZombie);
  let using = false;
  bot.activateItem = () => { using = true; };
  bot.deactivateItem = () => { using = false; };
  (bot as FakeBot & { quickBarSlot: number }).quickBarSlot = 0;
  bot.setQuickBarSlot = () => { using = false; };
  Object.assign(weapons, { projectileDefence: () => null });
  const shield = weapons.currentLoadout().shield;
  assert.equal(weapons.currentLoadout().kind, "bow", "the zombie starts 7.5 blocks away");
  const timer = setInterval(() => {
    zombie.position.x -= 0.25;
    bot.emit("physicsTick");
  }, 1);
  try {
    const shot = await weapons.shoot(shield);
    assert.equal(shot, "melee_imminent");
  } finally { clearInterval(timer); }
  const stages = decisions.filter((event) => event.boundary === "item_use").map((event) => event.stage);
  assert.ok(stages.includes("bow_draw_started"));
  assert.ok(stages.includes("bow_cancelled"), `stages: ${stages.join(", ")}`);
  assert.ok(!stages.includes("bow_released"), "no arrow leaves with the guard down");
  assert.equal(using, false);
  assert.ok(zombie.position.distanceTo(bot.entity.position) > 3, "cancelled before the zombie reached its swing");
}

test("a draw is cancelled, not released, once a walking attacker becomes imminent", () => assertCancelledDraw(false));
test("a held fight cancels its draw when its own quarry closes", () => assertCancelledDraw(true));
