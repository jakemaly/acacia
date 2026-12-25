import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../runner/action-runner.js";
import { craftingBot, craftingRegistry } from "../../test-support/crafting.js";
import {
  createCraftItemAction,
  formatCraftItemResult,
  parseCraftItemRequest,
  craftItem,
} from "./index.js";
const navigation = {} as NavigationRuntime;

test("combines repeated items of one batch into one requested count each", () => {
  assert.deepEqual(
    parseCraftItemRequest({
      items: [
        { item_name: "stone_pickaxe", count: 2 },
        { item_name: "stick" },
        { item_name: "stick", count: 3 },
      ],
    }),
    {
      items: [
        { itemName: "stone_pickaxe", count: 2 },
        { itemName: "stick", count: 4 },
      ],
    },
  );
});

test("craft_item verifies the requested destination before counting the batch complete", async () => {
  for (const confirmsEquip of [true, false]) {
    const { bot, craftCalls } = craftingBot({ oak_log: 1, cobblestone: 3 }, true);
    Object.assign(bot, {
      equip: async (item: typeof bot.heldItem) => {
        if (confirmsEquip) bot.heldItem = item;
      },
    });
    const output = await new ActionRunner().run(createCraftItemAction(bot, navigation), {
      items: [{ item_name: "stone_pickaxe", equip_to: "hand" }],
    });
    assert.equal(output.result.status, confirmsEquip ? "succeeded" : "partial");
    assert.ok("craft" in output.result);
    assert.ok(craftCalls.includes("stone_pickaxe"));
    assert.equal(output.result.craft.items[0].gained, 1);
    assert.equal(output.result.equip?.equipment.hand, confirmsEquip ? "stone_pickaxe" : null);
    assert.equal(output.request?.evidence?.completion.observed, confirmsEquip);
  }
});

for (const swap of ["confirmed", "rejected", "unobserved"] as const) {
  test(`craft_item selects a fresh shield when the offhand already holds a worn shield (${swap})`, async () => {
    const { bot } = craftingBot({ oak_planks: 12, iron_ingot: 2 }, true);
    const slots = bot.inventory.slots;
    const worn = { name: "shield", count: 1, type: bot.registry.itemsByName.shield.id, durabilityUsed: 237 };
    slots[45] = worn as NonNullable<Bot["heldItem"]>;
    const craft = bot.craft.bind(bot);
    const stacks = bot.inventory.items.bind(bot.inventory);
    Object.assign(bot, {
      quickBarSlot: 0,
      craft: async (...args: Parameters<Bot["craft"]>) => {
        await craft(...args);
        stacks().filter((item) => item.name === "shield").forEach((item, index) => {
          slots[28 + index * 4] = item;
        });
      },
      clickWindow: async (slot: number, button: number, mode: number) => {
        assert.equal(mode, 2);
        if (slot === 45 && swap === "rejected") throw new Error("Server refused the swap");
        if (slot === 45 && swap === "unobserved") return;
        const hotbar = 36 + button;
        [slots[slot], slots[hotbar]] = [slots[hotbar] ?? null, slots[slot] ?? null];
      },
    });
    const output = await new ActionRunner().run(createCraftItemAction(bot, navigation), {
      items: [{ item_name: "shield", count: 2, equip_to: "off-hand" }],
    });
    assert.ok("craft" in output.result);
    assert.equal(output.result.craft.items[0]?.gained, 2);
    assert.equal(slots[32]?.durabilityUsed, 0, "one fresh shield remains carried as a spare");
    assert.equal(slots[45]?.durabilityUsed, swap === "confirmed" ? 0 : 237);
    assert.equal(output.result.status, swap === "confirmed" ? "succeeded" : "partial");
    assert.equal(output.result.equip?.equipped[0]?.equipped, swap === "confirmed");
    assert.equal(output.request?.evidence?.completion.observed, swap === "confirmed");
  });
}

test("craft_item rejects two intended items for the same final slot", () => {
  assert.throws(() => parseCraftItemRequest({ items: [
    { item_name: "stone_pickaxe", equip_to: "hand" },
    { item_name: "stone_axe", equip_to: "hand" },
  ] }), /same equipment destination/);
});

test("craft_item reports a partial result when an earlier equipped item disappears during the batch", async () => {
  const { bot } = craftingBot({ oak_log: 2, cobblestone: 6 }, true);
  Object.assign(bot, {
    equip: async (item: typeof bot.heldItem, destination: string) => {
      if (destination === "hand") bot.heldItem = item;
      else {
        bot.inventory.slots[bot.getEquipmentDestSlot("off-hand")] = item;
        bot.heldItem = null;
      }
    },
  });
  const output = await new ActionRunner().run(createCraftItemAction(bot, navigation), {
    items: [{ item_name: "stone_pickaxe", equip_to: "hand" }, { item_name: "stone_axe", equip_to: "off-hand" }],
  });
  assert.equal(output.result.status, "partial");
  assert.ok("equip" in output.result);
  assert.equal(output.result.equip?.equipment.hand, null);
  assert.equal(output.result.equip?.equipment.offHand, "stone_axe");
  assert.equal(output.request?.evidence?.completion.observed, false);
});

const completedBatches = [
  {
    name: "one target reached through its intermediate",
    carried: { oak_log: 1 },
    tableAvailable: false,
    items: [{ itemName: "stick", count: 4 }],
    craftCalls: ["oak_planks", "stick"],
    gains: [{ item: "stick", gained: 4 }],
  },
  {
    name: "two targets sharing one inventory plan",
    carried: { oak_log: 1 },
    tableAvailable: false,
    items: [
      { itemName: "stick", count: 4 },
      { itemName: "oak_button", count: 1 },
    ],
    craftCalls: ["oak_planks", "stick", "oak_button"],
    gains: [
      { item: "stick", gained: 4 },
      { item: "oak_button", gained: 1 },
    ],
  },
  {
    name: "a whole recipe batch larger than the request",
    carried: { oak_planks: 2 },
    tableAvailable: false,
    items: [{ itemName: "stick", count: 1 }],
    craftCalls: ["stick"],
    gains: [{ item: "stick", gained: 4 }],
  },
  {
    name: "a tool crafted recursively at a nearby table",
    carried: { oak_log: 1, cobblestone: 3 },
    tableAvailable: true,
    items: [{ itemName: "stone_pickaxe", count: 1 }],
    craftCalls: ["oak_planks", "stick", "stone_pickaxe"],
    gains: [{ item: "stone_pickaxe", gained: 1 }],
  },
] as const;

test("crafts each requested target and reports the gain actually observed in inventory", async () => {
  for (const row of completedBatches) {
    const { bot, craftCalls } = craftingBot({ ...row.carried }, row.tableAvailable);
    const result = await craftItem(bot, navigation, { items: [...row.items] }, {});

    assert.equal(result.status, "succeeded", row.name);
    assert.deepEqual(craftCalls, [...row.craftCalls], row.name);
    assert.deepEqual(
      result.craft.items.map(({ item, gained }) => ({ item, gained })),
      row.gains,
      row.name,
    );
    assert.equal(result.craft.completedSteps, row.craftCalls.length, row.name);
    assert.ok(
      result.craft.items.every(({ confirmed }) => confirmed),
      `${row.name}: every requested target is confirmed`,
    );
    assert.doesNotMatch(formatCraftItemResult(result), /not confirmed/, row.name);
    assert.match(formatCraftItemResult(result), /Selected recipe paths/, row.name);
  }
});

const missingMaterialBatches = [
  {
    name: "the workstation's own materials",
    carried: { oak_log: 1, cobblestone: 3 },
    items: [{ itemName: "stone_pickaxe", count: 1 }],
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    missingMaterials: undefined,
    requiresCraftingTable: true,
    markdown: undefined,
    tree: undefined,
  },
  {
    name: "the extra log a reserved plank, stick and tool batch still needs",
    carried: { oak_log: 10, cobblestone: 13 },
    items: [
      { itemName: "oak_planks", count: 32 },
      { itemName: "stick", count: 12 },
      { itemName: "stone_pickaxe", count: 1 },
      { itemName: "stone_axe", count: 1 },
    ],
    requiredMaterials: undefined,
    carriedMaterials: undefined,
    missingMaterials: [{ item: "oak_log", count: 1 }],
    requiresCraftingTable: true,
    markdown: /Carried leaf materials reserved: cobblestone ×6, oak_log ×10/,
    tree: /crafting_table/,
  },
] as const;

test("reports the combined materials a batch is short of without consuming any ingredient", async () => {
  for (const row of missingMaterialBatches) {
    const { bot, craftCalls } = craftingBot({ ...row.carried });
    const result = await craftItem(bot, navigation, { items: [...row.items] }, {});

    assert.equal(result.status, "failed", row.name);
    assert.match("error" in result ? result.error : "", /includes a separate table to place.*CRAFT_MATERIALS_MISSING/, row.name);
    assert.deepEqual(craftCalls, [], `${row.name}: a refused plan crafts nothing`);
    assert.equal(result.craft.plan?.requiresCraftingTable, row.requiresCraftingTable, row.name);
    if (row.requiredMaterials) assert.deepEqual(result.craft.plan?.requiredMaterials, row.requiredMaterials, row.name);
    if (row.carriedMaterials) assert.deepEqual(result.craft.plan?.carriedMaterials, row.carriedMaterials, row.name);
    if (row.missingMaterials) assert.deepEqual(result.craft.plan?.missingMaterials, row.missingMaterials, row.name);
    if (row.tree) assert.match(result.craft.plan?.tree ?? "", row.tree, row.name);
    if (row.markdown) assert.match(formatCraftItemResult(result), row.markdown, row.name);
  }
});

test("budgets the starting planks separately from the net plank gain in a plank and stick batch", async () => {
  const nativeRecipes = (createRequire(import.meta.url)("prismarine-recipe") as (registry: unknown) => {
    Recipe: { find(itemType: number, metadata: null): ReturnType<Bot["recipesAll"]> };
  })(craftingRegistry).Recipe;
  const recipesAll: Bot["recipesAll"] = (itemType) => nativeRecipes.find(itemType, null);
  const request = parseCraftItemRequest({
    items: [{ item_name: "oak_planks", count: 12 }, { item_name: "stick", count: 12 }],
  });

  const short = craftingBot({ oak_log: 4, oak_planks: 2 });
  short.bot.recipesAll = recipesAll;
  const refused = await craftItem(short.bot, navigation, request, {}, { inventorySettleMs: 20 });
  assert.equal(refused.status, "failed");
  assert.deepEqual(refused.craft.plan?.missingMaterials, [{ item: "oak_log", count: 1 }]);
  assert.equal(short.craftCalls.length, 0);
  assert.equal(short.counts.get(craftingRegistry.itemsByName.oak_log!.id), 4);
  assert.equal(short.counts.get(craftingRegistry.itemsByName.oak_planks!.id), 2);

  const supplied = craftingBot({ oak_log: 5, oak_planks: 2 });
  supplied.bot.recipesAll = recipesAll;
  const completed = await craftItem(supplied.bot, navigation, request, {});
  assert.equal(completed.status, "succeeded");
  assert.deepEqual(completed.craft.items.map(({ item, gained }) => ({ item, gained })), [
    { item: "oak_planks", gained: 14 },
    { item: "stick", gained: 12 },
  ]);
});

test("temporary crafting requires a carried table even with a nearby table and bootstrap ingredients", async () => {
  const { bot, craftCalls } = craftingBot({ oak_log: 10, cobblestone: 3 }, true);
  const request = parseCraftItemRequest({ temporary_workstation: true, items: [{ item_name: "stone_pickaxe" }] });
  assert.equal(request.temporaryWorkstation, true);
  const result = await craftItem(bot, navigation, request, {});
  assert.equal(result.status, "failed");
  assert.match(result.error, /WORKSTATION_NOT_CARRIED.*crafting_table/);
  assert.deepEqual(craftCalls, []);
});

test("a native crafting failure claims no output and still asks for the inventory window to close", async () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const closed: unknown[] = [];
  Object.assign(bot, {
    closeWindow: (window: unknown) => {
      closed.push(window);
    },
    craft: async () => {
      throw new Error("Server did not supply the expected crafting result");
    },
  });

  const result = await craftItem(
    bot,
    navigation,
    { items: [{ itemName: "crafting_table", count: 1 }] },
    {},
    { inventorySettleMs: 20 },
  );

  assert.equal(result.status, "failed");
  assert.match(
    "error" in result ? result.error : "",
    /CRAFT_EXECUTION_FAILED.*Server did not supply the expected crafting result/,
  );
  assert.equal(result.craft.items[0].gained, 0);
  assert.deepEqual(closed, [bot.inventory, bot.inventory]);
});

test("caller cancellation stops a recursive plan between recipe effects", async () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const controller = new AbortController();
  const originalCraft = bot.craft.bind(bot);
  let calls = 0;
  bot.craft = async (...argumentsValue) => {
    await originalCraft(...argumentsValue);
    calls += 1;
    if (calls === 1) controller.abort(new Error("stop recursive crafting"));
  };

  const output = await new ActionRunner().run(
    createCraftItemAction(bot, navigation),
    { items: [{ item_name: "stick", count: 4 }] },
    controller.signal,
  );

  assert.equal(output.result.status, "cancelled");
  assert.equal(calls, 1);
});
