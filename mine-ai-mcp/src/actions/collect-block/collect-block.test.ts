import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { collectBlockInputSchema, formatCollectBlockResult, parseCollectBlockRequest } from "./index.js";
import { breakBudget } from "./contract.js";
import type { Navigate, NavigationRuntime } from "../../navigation/index.js";
import { blockReader } from "../../navigation/mineflayer/world.js";
import { botFixture, type FakeStack } from "../../test-support/bot.js";
import { blockNamed } from "../../test-support/world.js";
import { collectBlock, inventoryStop, isBridgeDeck, pursuedInventoryStop, settle } from "./collect-block.js";
import { blockClass } from "../../world/block-class.js";

test("capacity admission allows a clearing break with free space or a compatible partial stack", () => {
  let empty = 4;
  const stacks = [{ name: "cobbled_deepslate", count: 63, stackSize: 64 }];
  const bot = botFixture({ items: stacks });
  bot.inventory.emptySlotCount = () => empty;
  const request = parseCollectBlockRequest({ block_name: "deepslate", count: 1 });
  const collectable = new Set(["cobbled_deepslate"]);
  assert.equal(inventoryStop(bot, request, collectable), null);
  empty = 0;
  assert.equal(inventoryStop(bot, request, collectable), null);
  stacks[0]!.count = 64;
  assert.match(inventoryStop(bot, request, collectable) ?? "", /INVENTORY_FULL.*no room in a stack of cobbled_deepslate/);
  assert.equal(inventoryStop(bot, { ...request, allowFullInventory: true }, collectable), null);
});

test("a running collection asks whether the drop being walked to can enter, not whether any matching stack can", () => {
  const stacks = [{ name: "birch_log", count: 3, stackSize: 64 }];
  const bot = botFixture({
    items: stacks,
    entities: {
      7: { id: 7, name: "item", getDroppedItem: () => ({ name: "oak_log" }) },
      8: { id: 8, name: "item", getDroppedItem: () => ({ name: "birch_log" }) },
    },
  });
  bot.inventory.emptySlotCount = () => 0;
  const request = parseCollectBlockRequest({ block_name: "logs", count: 4 });
  const collectable = new Set(["oak_log", "birch_log"]);
  const drop = (entityId: number) => ({ kind: "drop" as const, entityId, position: { x: 0, y: 64, z: 0 } });
  assert.equal(pursuedInventoryStop(bot, request, collectable, []), null);
  assert.equal(pursuedInventoryStop(bot, request, collectable, [drop(8)]), null);
  assert.match(
    pursuedInventoryStop(bot, request, collectable, [drop(7)]) ?? "",
    /INVENTORY_FULL.*no room in a stack of oak_log/,
  );
  assert.equal(pursuedInventoryStop(bot, { ...request, allowFullInventory: true }, collectable, [drop(7)]), null);
});

test("sixteen obsidian cannot conceal a casting bucket absent from the final inventory", () => {
  const stacks = [{ name: "obsidian", count: 16 }];
  const bot = botFixture({ items: stacks });
  const request = parseCollectBlockRequest({ block_name: "obsidian", count: 16 });
  const result = settle(bot, request, { water_bucket: 1 }, new Set(["obsidian"]), new Vec3(0, 0, 0), {
    status: "satisfied",
    broken: [],
    reason: null,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.collected.gained, 16);
  assert.match(result.error ?? "", /CASTING_BUCKET_MISSING.*1 to 0/);
  stacks.push({ name: "bucket", count: 1 });
  assert.equal(
    settle(bot, request, { water_bucket: 1 }, new Set(["obsidian"]), new Vec3(0, 0, 0), {
      status: "satisfied",
      broken: [],
      reason: null,
    }).status,
    "succeeded",
  );
});

test("collect_block presents collection evidence as Markdown", () => {
  const markdown = formatCollectBlockResult({
    status: "partial",
    error: "One drop was not recovered.",
    collected: {
      requested: 3,
      gained: 2,
      gainedByItem: { oak_log: 2 },
      blocksBroken: 3,
      brokenAt: [
        { x: 102, y: 4, z: 92, distanceFromStart: 1.4 },
        { x: 102, y: 5, z: 92, distanceFromStart: 2.1 },
        { x: 86, y: -55, z: 94, distanceFromStart: 61.3 },
      ],
    },
  });

  assert.match(markdown, /Inventory gained: 2/);
  assert.match(markdown, /Matching blocks broken: 3\n  - 102,4,92 \(1\.4 blocks from the start\)\n  - 102,5,92/);
  assert.match(markdown, /86,-55,94 \(61\.3 blocks from the start\)/);
  assert.match(markdown, /`oak_log`: 2/);
  assert.match(markdown, /Observed stop.*One drop was not recovered/s);
});

test("collect_block parses MCP arguments into its normalized action model", () => {
  assert.deepEqual(
    parseCollectBlockRequest({
      block_name: " MINECRAFT:OAK_LOG ",
      count: 4,
      scaffold: false,
      allow_full_inventory: true,
    }),
    {
      selector: "oak_log",
      requested: 4,
      exactTarget: null,
      scaffolding: false,
      allowFullInventory: true,
      onToolLoss: "stop",
    },
  );
  assert.deepEqual(parseCollectBlockRequest({ block_name: "oak_log", x: 8, y: 64, z: -3 }), {
    selector: "oak_log",
    requested: 1,
    exactTarget: new Vec3(8, 64, -3),
    scaffolding: true,
    allowFullInventory: false,
    onToolLoss: "stop",
  });
  assert.throws(() => parseCollectBlockRequest({ block_name: "minecraft:" }), /must identify a block/);
  assert.throws(
    () => parseCollectBlockRequest({ block_name: "minecraft:water" }),
    /minecraft:water is not a mineable block/,
  );
  assert.equal(parseCollectBlockRequest({ block_name: "gravel", item_name: "minecraft:flint" }).itemName, "flint");
});

test("exact product refuses impossible loot before movement", async () => {
  const bot = botFixture();
  const navigation = { navigate: async () => { throw new Error("must not move"); } } as unknown as NavigationRuntime;
  const result = await collectBlock(bot, navigation, parseCollectBlockRequest({ block_name: "gravel", item_name: "diamond" }), {});
  assert.equal(result.status, "failed");
  assert.match(result.error, /COLLECT_ITEM_NOT_DROPPED.*diamond.*gravel/);
  assert.equal(result.collected.gained, 0);
});

test("a chance drop gets enough breaks to be likely while guaranteed drops keep a tight budget", () => {
  assert.equal(breakBudget(32, "cobblestone"), 36);
  assert.equal(breakBudget(32), 36);
  assert.ok(0.9 ** breakBudget(1, "flint") < 0.02);
  assert.ok(breakBudget(8, "flint") >= 160);
});

test("only flint gained during a flint request can satisfy the requested product", async () => {
 for (const suppliesFlint of [false, true]) {
  const target = new Vec3(8, 64, 0);
  let targetBlock = "gravel";
  const items: FakeStack[] = [];
  const bot = botFixture({ items, blocks: cell => blockNamed(cell.floored().equals(target) ? targetBlock : cell.y < 64 ? "stone" : "air", cell.floored()) as never });
  const navigation = {
    navigate: async () => {
      targetBlock = "air";
      items.push({ name: "gravel", count: 64 });
      if (suppliesFlint) items.push({ name: "flint", count: 1 });
      bot.entity.position.set(8.5, 64, 0.5);
      return { status: "completed", elapsedMs: 1 };
    },
    breakBlockInPlace: async () => ({ status: "broken" }),
    world: { blockAt: blockReader(bot), revision: 0, onChange: () => () => undefined },
    cancel: () => undefined,
  } as unknown as NavigationRuntime;
  const result = await collectBlock(bot, navigation, parseCollectBlockRequest({
    block_name: "gravel", item_name: "flint", x: 8, y: 64, z: 0, scaffold: false,
  }), {});
  assert.equal(result.status === "succeeded", suppliesFlint);
  assert.equal(result.collected.gained, suppliesFlint ? 1 : 0);
  assert.deepEqual(result.collected.gainedByItem, suppliesFlint ? { flint: 1 } : {});
 }
});

test("exact collection accepts one or omitted count and rejects larger counts at the input boundary", () => {
  const target = { block_name: "coal_ore", x: 6, y: -59, z: 0 };
  assert.equal(collectBlockInputSchema.parse(target).count, 1);
  assert.equal(collectBlockInputSchema.parse({ ...target, count: 1 }).count, 1);
  assert.equal(collectBlockInputSchema.parse({ block_name: "coal_ore", count: 3 }).count, 3);

  for (const count of [2, 3, 32]) {
    const result = collectBlockInputSchema.safeParse({ ...target, count });
    assert.ok(!result.success, "Contradictory exact-target count was accepted");
    assert.deepEqual(result.error.issues.map(({ path, message }) => ({ path, message })), [{
      path: ["count"],
      message: "Exact coordinates select one block. Omit count or set it to 1. To collect multiple blocks, omit x, y, and z.",
    }]);
  }
});

test("generic wart collection selects a mature plant, breaks it in place and counts the pickup", async () => {
  const mature = new Vec3(1, 64, 0);
  const young = new Vec3(0, 64, 0);
  const items: FakeStack[] = [];
  let present = true;
  const bot = botFixture({
    items,
    blocks: (position) => {
      const cell = position.floored();
      if ((cell.equals(mature) && present) || cell.equals(young)) {
        const state = cell.equals(mature) ? bot.registry.blocksByName.nether_wart!.maxStateId
          : bot.registry.blocksByName.nether_wart!.minStateId;
        const block = blockClass(bot).fromStateId(state, 0);
        block.position = cell;
        return block as never;
      }
      return blockNamed(cell.y < 64 ? "stone" : "air", cell) as never;
    },
  });
  const wart = bot.registry.blocksByName.nether_wart!;
  const air = bot.registry.blocksByName.air!.defaultState;
  bot.world.getColumns = () => [{ chunkX: 0, chunkZ: 0, column: {
    minY: 64, sections: [{ solidBlockCount: 2, palette: [air, wart.minStateId, wart.maxStateId], data: {},
      get: ({ x, y, z }: Vec3) => y === 0 && z === 0 && x === 1 && present ? wart.maxStateId
        : y === 0 && z === 0 && x === 0 ? wart.minStateId : air }],
  } }] as never;
  let swings = 0;
  const navigation = {
    navigate: async () => { throw new Error("Adjacent mature wart should be broken from a working stance"); },
    breakBlockInPlace: async ({ position }: { position: Vec3 }) => {
      assert.deepEqual({ x: position.x, y: position.y, z: position.z }, { x: 1, y: 64, z: 0 });
      swings++;
      present = false;
      items.push({ name: "nether_wart", count: 2 });
      return { status: "broken" };
    },
    world: { blockAt: blockReader(bot), revision: 0, onChange: () => () => undefined },
    cancel: () => undefined,
  } as unknown as NavigationRuntime;
  const result = await collectBlock(bot, navigation, parseCollectBlockRequest({ block_name: "nether_wart" }), {});
  assert.equal(swings, 1, JSON.stringify(result));
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.collected.gainedByItem.nether_wart, 2);
});

test("collection stops on the selected pickaxe's tier loss unless on_tool_loss continues", async () => {
  for (const { onToolLoss, backup } of [
    { onToolLoss: "stop", backup: true },
    { onToolLoss: "continue", backup: true },
    { onToolLoss: "stop", backup: false },
  ] as const) {
    const target = new Vec3(8, 64, 0);
    let targetBlock = "stone";
    const nameAt = (cell: Vec3) => (cell.equals(target) ? targetBlock : cell.y <= 63 ? "stone" : "air");
    const items: FakeStack[] = [{ name: "diamond_pickaxe", count: 1, slot: 36, maxDurability: 1561, durabilityUsed: 1560 }];
    if (backup) items.push({ name: "stone_pickaxe", count: 1, slot: 9, maxDurability: 131, durabilityUsed: 0 });
    const bot = botFixture({ items, blocks: (cell) => blockNamed(nameAt(cell.floored()), cell.floored()) as never });
    let stopped: boolean | null = null;
    const route: Navigate = async ({ stopSignal, onToolSelected }) => {
      onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
      items.splice(0, 1);
      bot.inventory.emit("updateSlot", 36, null);
      await Promise.resolve();
      stopped = stopSignal?.aborted ?? false;
      if (stopped) return { status: "stopped", reason: String(stopSignal!.reason), elapsedMs: 1 };
      targetBlock = "air";
      items.push({ name: "cobblestone", count: 1, slot: 10 });
      bot.entity.position.set(8.5, 64, 0.5);
      return { status: "completed", elapsedMs: 1 };
    };
    const navigation = {
      navigate: route,
      breakBlockInPlace: async () => ({ status: "broken" }),
      world: { blockAt: blockReader(bot), revision: 0, onChange: () => () => undefined },
      cancel: () => undefined,
    } as unknown as NavigationRuntime;
    const request = parseCollectBlockRequest({
      block_name: "stone", x: target.x, y: target.y, z: target.z, scaffold: false, on_tool_loss: onToolLoss,
    });
    const result = await collectBlock(bot, navigation, request, {});
    const label = `${onToolLoss} with${backup ? "" : "out"} a stone pickaxe: ${JSON.stringify(result)}`;
    if (onToolLoss === "continue") {
      assert.equal(stopped, false, label);
      assert.equal(result.status, "succeeded", label);
      assert.equal(result.collected.gained, 1, label);
    } else {
      assert.equal(stopped, true, label);
      assert.notEqual(result.status, "succeeded", label);
      const remains = backup ? /diamond_pickaxe was lost.*stone pickaxe remains/ : /diamond_pickaxe was lost.*no pickaxe remains/;
      assert.match("error" in result ? result.error : "", new RegExp(`TOOL_TIER_LOST.*${remains.source}`), label);
    }
  }
});

test("bridge blocks over open air or lava are footing, not a source of netherrack", () => {
  const bot = botFixture({ blocks: { "0,64,0": "netherrack", "5,64,0": "netherrack", "5,63,0": "lava", "9,64,0": "netherrack", "9,65,0": "netherrack" }, groundY: 0 });
  const at = (x: number, y: number) => bot.blockAt(new Vec3(x, y, 0))!;
  assert.equal(isBridgeDeck(bot, at(0, 64)), true);
  assert.equal(isBridgeDeck(bot, at(5, 64)), true);
  assert.equal(isBridgeDeck(bot, at(9, 64)), false, "a ceiling has rock above it");
  assert.equal(isBridgeDeck(bot, at(3, -1)), false, "terrain has rock below it");
});
