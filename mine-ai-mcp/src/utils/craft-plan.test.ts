import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
const requireNative = createRequire(import.meta.url);
import { craftingBot, craftingRegistry as registry } from "../test-support/crafting.js";
import { planCraftingFromInventory } from "./craft-plan.js";

test("turns Mineflayer recipes into stable recursive steps and readable trees", () => {
  const { bot } = craftingBot({ oak_log: 1, cobblestone: 3 });
  const target = registry.itemsByName.stone_pickaxe;

  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 1 }]);

  assert.equal(preparation.kind, "ready");
  assert.deepEqual(
    preparation.plan.steps.map((step) => step.item),
    ["oak_planks", "stick", "stone_pickaxe"],
  );
  assert.deepEqual(preparation.plan.requiredMaterials, [
    { item: "cobblestone", count: 3 },
    { item: "oak_log", count: 1 },
  ]);
  assert.equal(preparation.plan.requiresCraftingTable, true);
  assert.match(preparation.plan.tree, /stone_pickaxe x1/);
  assert.match(preparation.plan.tree, /stick x2/);
  assert.match(preparation.plan.tree, /oak_log x1/);
});

test("exposes missing leaves instead of the requested item", () => {
  const { bot } = craftingBot({});
  const target = registry.itemsByName.stone_pickaxe;

  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 1 }]);

  assert.equal(preparation.kind, "missing_materials");
  assert.ok(preparation.plan.missingMaterials.length > 0);
  assert.ok(preparation.plan.missingMaterials.every((material) => material.item !== "stone_pickaxe"));
  assert.match(preparation.plan.tree, /missing/);
  assert.equal(preparation.plan.steps.at(-1)?.item, "stone_pickaxe");
});

test("distinguishes an item with no crafting recipe", () => {
  const { bot } = craftingBot({});

  const preparation = planCraftingFromInventory(bot, [{ ...registry.itemsByName.apple, count: 1 }]);

  assert.equal(preparation.kind, "uncraftable");
  assert.deepEqual(preparation.items, ["apple"]);
  assert.equal(preparation.plan.tree, "apple x1");
});

test("returns executable applications in dependency order", () => {
  const { bot } = craftingBot({ oak_log: 1 });
  const target = registry.itemsByName.stick;
  const preparation = planCraftingFromInventory(bot, [{ ...target, count: 4 }]);
  assert.equal(preparation.kind, "ready");

  assert.deepEqual(
    preparation.applications.map(({ recipe }) => registry.items[recipe.result.id].name),
    ["oak_planks", "stick"],
  );
});

test("shares intermediate surplus across requested targets", () => {
  const { bot } = craftingBot({ oak_log: 1 });

  const preparation = planCraftingFromInventory(bot, [
    { ...registry.itemsByName.stick, count: 4 },
    { ...registry.itemsByName.oak_button, count: 1 },
  ]);

  assert.equal(preparation.kind, "ready");
  assert.deepEqual(preparation.plan.requiredMaterials, [{ item: "oak_log", count: 1 }]);
  assert.match(preparation.plan.tree, /stick x4/);
  assert.match(preparation.plan.tree, /oak_button x1/);
});

test("reserves one shared inventory before declaring a batch ready", () => {
  const { bot } = craftingBot({ oak_log: 1 });

  const preparation = planCraftingFromInventory(bot, [
    { ...registry.itemsByName.stick, count: 4 },
    { ...registry.itemsByName.crafting_table, count: 1 },
  ]);

  assert.equal(preparation.kind, "missing_materials");
  assert.deepEqual(preparation.plan.missingMaterials, [{ item: "oak_log", count: 1 }]);
});

function withNativeRecipes(carried: Record<string, number>) {
  const fixture = craftingBot(carried, true);
  const Recipe = (requireNative("prismarine-recipe") as (registry: unknown) => {
    Recipe: { find(id: number, metadata: null): ReturnType<typeof fixture.bot.recipesAll> };
  })(registry).Recipe;
  fixture.bot.recipesAll = (id) => Recipe.find(id, null);
  return fixture;
}

test("allocates mixed vanilla planks for a white bed", () => {
  const { bot } = withNativeRecipes({ white_wool: 4, oak_planks: 2, spruce_planks: 1 });
  const p = planCraftingFromInventory(bot, [{ ...registry.itemsByName.white_bed!, count: 1 }]);
  assert.equal(p.kind, "ready", JSON.stringify(p.plan));
  if (p.kind !== "ready") return;
  assert.deepEqual(p.plan.requiredMaterials, [
    { item: "oak_planks", count: 2 }, { item: "spruce_planks", count: 1 }, { item: "white_wool", count: 3 },
  ]);
  const shape = p.applications.at(-1)!.recipe.inShape!;
  assert.deepEqual(shape[1]!.map(i => registry.items[i.id]!.name).sort(), ["oak_planks", "oak_planks", "spruce_planks"]);
});

test("mixes the independent plank slots of a crafting table", () => {
  const { bot } = withNativeRecipes({ oak_planks: 2, spruce_planks: 2 });
  const p = planCraftingFromInventory(bot, [{ ...registry.itemsByName.crafting_table!, count: 1 }]);
  assert.equal(p.kind, "ready", JSON.stringify(p.plan));
  if (p.kind !== "ready") return;
  assert.deepEqual(p.applications.at(-1)!.recipe.inShape!.flat().map(i => registry.items[i.id]!.name).sort(),
    ["oak_planks", "oak_planks", "spruce_planks", "spruce_planks"]);
});

test("reserves uneven mixed material across two applications without reuse", () => {
  const { bot } = withNativeRecipes({ white_wool: 6, oak_planks: 2, spruce_planks: 4 });
  const p = planCraftingFromInventory(bot, [{ ...registry.itemsByName.white_bed!, count: 2 }]);
  assert.equal(p.kind, "ready", JSON.stringify(p.plan));
  if (p.kind !== "ready") return;
  assert.equal(p.applications.length, 2);
  assert.deepEqual(p.plan.requiredMaterials, [
    { item: "oak_planks", count: 2 }, { item: "spruce_planks", count: 4 }, { item: "white_wool", count: 6 },
  ]);
});

test("does not invent a missing mixed material or apply 1.21.4 templates to another version", () => {
  const short = withNativeRecipes({ white_wool: 3, oak_planks: 1, spruce_planks: 1 });
  assert.equal(planCraftingFromInventory(short.bot, [{ ...registry.itemsByName.white_bed!, count: 1 }]).kind, "missing_materials");
  const other = withNativeRecipes({ white_wool: 3, oak_planks: 2, spruce_planks: 1 });
  Object.defineProperty(other.bot, "version", { value: "1.20.4" });
  assert.equal(planCraftingFromInventory(other.bot, [{ ...registry.itemsByName.white_bed!, count: 1 }]).kind, "missing_materials");
});

test("mixes vanilla stone-tool materials", () => {
  const { bot } = withNativeRecipes({ stick: 2, cobblestone: 2, cobbled_deepslate: 1 });
  const p = planCraftingFromInventory(bot, [{ ...registry.itemsByName.stone_pickaxe!, count: 1 }]);
  assert.equal(p.kind, "ready", JSON.stringify(p.plan));
  if (p.kind !== "ready") return;
  assert.deepEqual(p.applications.at(-1)!.recipe.inShape![0]!.map(i => registry.items[i.id]!.name).sort(),
    ["cobbled_deepslate", "cobblestone", "cobblestone"]);
});
