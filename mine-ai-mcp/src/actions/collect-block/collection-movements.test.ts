import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import { type LoadedBlock, loadedObservation, packKey } from "../../navigation/world/world.js";
import { TERRAIN_BREAK_PENALTY } from "../../navigation/mineflayer/movement-policy.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { createCollectionMovements, type CollectionMovementOptions } from "./collection-movements.js";
import { flatWorld } from "../../test-support/navigation.js";
import { createMovements } from "../../navigation/runtime.js";
import { blockClass } from "../../world/block-class.js";

const world = flatWorld();

function observation(stateId: number): LoadedBlock {
  return loadedObservation(stateId, [], {
    empty: false,
    liquid: null,
    liquidSource: false,
    waterlogged: false,
    waterloggable: false,
    climbable: false,
    openable: false,
    open: false,
    activationGroup: null,
    upperHalf: false,
    falling: false,
    yielding: false,
    damaging: false,
    interactive: false,
    parkourTakeoff: "normal",
    safeToBreak: true,
  });
}

function collectionBot(harvestable: boolean) {
  const items = [
    { name: "dirt", count: 2 },
    { name: "cobblestone", count: 3 },
  ];
  if (harvestable) items.push({ name: "iron_pickaxe", count: 1 });
  return botFixture({ items });
}

function collectionPolicy(bot: Bot, options: Partial<CollectionMovementOptions> = {}) {
  return createCollectionMovements(bot, {
    exactTarget: null,
    matchingStateIds: new Set(),
    protectedBlockNames: [],
    protectedScaffoldNames: [],
    scaffolding: false,
    ...options,
  });
}

test("expresses Collect's constraints through the production policy factory", () => {
  const bot = collectionBot(true);
  const policy = collectionPolicy(bot, {
    protectedBlockNames: ["oak_log"],
    protectedScaffoldNames: ["cobblestone"],
    scaffolding: true,
  });

  assert.equal(policy.maximumDrop, 3);
  assert.equal(policy.allowDoors, true);
  assert.equal(policy.allowParkour, true);
  assert.equal(policy.scaffold?.itemType, bot.registry.itemsByName.dirt.id);
  assert.equal(
    policy.evaluateBreak(observation(bot.registry.blocksByName.oak_log.defaultState), { x: 2, y: 64, z: 0 }, world)
      .decision.kind,
    "prohibited",
  );
  const breaking = policy.evaluateBreak(
    observation(bot.registry.blocksByName.stone.defaultState),
    { x: 0, y: 63, z: 0 },
    world,
  ).decision;
  assert.deepEqual(breaking, { kind: "penalized", reason: "prefer a route that preserves terrain", cost: 2 });
  assert.ok(breaking.kind === "penalized" && breaking.cost < TERRAIN_BREAK_PENALTY);
});

test("collects a requested door without giving navigation permission to mine other passages", () => {
  const bot = collectionBot(true);
  const birch = observation(bot.registry.blocksByName.birch_door.defaultState);
  const oak = observation(bot.registry.blocksByName.oak_door.defaultState);
  const birchDoor = { ...birch, traits: { ...birch.traits, openable: true } };
  const oakDoor = { ...oak, traits: { ...oak.traits, openable: true } };
  const position = { x: 2, y: 64, z: 0 };
  const policy = collectionPolicy(bot, { matchingStateIds: new Set([birch.stateId]) });
  assert.equal(policy.allowDoors, true);
  assert.equal(policy.evaluateBreak(birchDoor, position, world).decision.kind, "penalized");
  assert.equal(policy.evaluateBreak(oakDoor, position, world).decision.kind, "prohibited");
  assert.equal(createMovements(bot).evaluateBreak(birchDoor, position, world).decision.kind, "prohibited");
  assert.equal(
    policy.evaluateBreak({ ...birchDoor, traits: { ...birchDoor.traits, safeToBreak: false } }, position, world)
      .decision.kind,
    "prohibited",
  );
  const protectedDoor = collectionPolicy(bot, {
    matchingStateIds: new Set([birch.stateId]),
    protectedBlockNames: ["birch_door"],
  });
  assert.equal(protectedDoor.evaluateBreak(birchDoor, position, world).decision.kind, "prohibited");
});

test("only an explicitly requested mature wart cell escapes crop protection", () => {
  const bot = collectionBot(true);
  const block = bot.registry.blocksByName.nether_wart;
  const Block = blockClass(bot);
  const wart = (state: number) => observeMineflayerBlock(Block.fromStateId(state, 0));
  const mature = wart(block.maxStateId);
  const immature = wart(block.minStateId);
  const target = { x: 2, y: 64, z: 0 };
  assert.equal(Block.fromStateId(block.maxStateId, 0).getProperties().age, "3");
  const requested = collectionPolicy(bot, { matchingStateIds: new Set([mature.stateId]) });
  assert.equal(requested.evaluateBreak(mature, target, world).decision.kind, "penalized");
  assert.equal(requested.evaluateBreak(immature, target, world).decision.kind, "prohibited");
  assert.equal(createMovements(bot).evaluateBreak(mature, target, world).decision.kind, "prohibited");
  assert.equal(collectionPolicy(bot).evaluateBreak(mature, target, world).decision.kind, "prohibited");
  assert.equal(collectionPolicy(bot, { matchingStateIds: new Set([mature.stateId]), protectedBlockNames: ["nether_wart"] })
    .evaluateBreak(mature, target, world).decision.kind, "prohibited");
  assert.equal(collectionPolicy(bot, { matchingStateIds: new Set([mature.stateId]), protectedCells: new Set([packKey(2, 64, 0)]) })
    .evaluateBreak(mature, target, world).decision.kind, "prohibited");
  bot.blockAt = () => Block.fromStateId(block.maxStateId, 0);
  const exact = collectionPolicy(bot, { matchingStateIds: new Set([mature.stateId]), exactTarget: new Vec3(3, 64, 0) });
  assert.equal(exact.evaluateBreak(mature, target, world).decision.kind, "prohibited");
  assert.equal(exact.evaluateBreak(mature, { x: 3, y: 64, z: 0 }, world).decision.kind, "penalized");
});

test("requires a harvestable route block and disables scaffolding when requested", () => {
  const bot = collectionBot(false);
  const policy = collectionPolicy(bot);

  assert.equal(policy.scaffold, null);
  assert.equal(policy.allowPlacing, false);
  assert.deepEqual(
    policy.evaluateBreak(observation(bot.registry.blocksByName.stone.defaultState), { x: 2, y: 64, z: 0 }, world)
      .decision,
    { kind: "prohibited", reason: "no carried tool can harvest this block" },
  );
});

test("evaluates a break from the registry with one inventory sweep, then from cache", () => {
  const bot = collectionBot(true);
  let blockReads = 0;
  let inventoryReads = 0;
  const originalBlockAt = bot.blockAt.bind(bot);
  const originalItems = bot.inventory.items.bind(bot.inventory);
  bot.blockAt = ((...args: Parameters<Bot["blockAt"]>) => {
    blockReads += 1;
    return originalBlockAt(...args);
  }) as Bot["blockAt"];
  bot.inventory.items = (() => {
    inventoryReads += 1;
    return originalItems();
  }) as Bot["inventory"]["items"];
  const policy = collectionPolicy(bot);

  policy.evaluateBreak(observation(bot.registry.blocksByName.stone.defaultState), { x: 2, y: 64, z: 0 }, world);
  policy.evaluateBreak(observation(bot.registry.blocksByName.stone.defaultState), { x: 3, y: 64, z: 0 }, world);

  assert.equal(blockReads, 0);
  assert.equal(inventoryReads, 1);
});

test("only the requested interactive block state may be broken, and only at a named cell", () => {
  const bot = collectionBot(true);
  const Block = blockClass(bot);
  const chestBlock = Block.fromStateId(bot.registry.blocksByName.chest.defaultState, 0);
  const chest = observeMineflayerBlock(chestBlock);
  const table = observeMineflayerBlock(Block.fromStateId(bot.registry.blocksByName.crafting_table.defaultState, 0));
  const position = { x: 2, y: 64, z: 0 };

  for (const [requested, other] of [
    [chest, table],
    [table, chest],
  ]) {
    const policy = collectionPolicy(bot, { matchingStateIds: new Set([requested!.stateId]) });
    const asked = requested === chest ? "the chest" : "the table";
    assert.equal(policy.evaluateBreak(requested!, position, world).decision.kind, "penalized", `${asked} was requested`);
    assert.equal(policy.evaluateBreak(other!, position, world).decision.kind, "prohibited", `only ${asked} was requested`);
  }

  bot.blockAt = () => chestBlock;
  const exact = collectionPolicy(bot, {
    exactTarget: new Vec3(4, 64, 0),
    matchingStateIds: new Set([chest.stateId]),
  });
  assert.equal(exact.evaluateBreak(chest, { x: 4, y: 64, z: 0 }, world).decision.kind, "penalized");
  assert.equal(exact.evaluateBreak(chest, position, world).decision.kind, "prohibited");
});
