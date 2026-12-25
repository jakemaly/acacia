import type { Bot } from "mineflayer";
import { isSafeScaffoldBlock, scaffoldBlockNames } from "../navigation/mineflayer/movement-policy.js";
import { REFLEX_AVOIDED_FOODS } from "../world/food.js";
import { carriedCount } from "../world/watchers/inventory-count.js";

const dragonHealthPerBed = 25;
export const oneCycleBedMinimum = (dragonHealth: number) => Math.ceil(dragonHealth / dragonHealthPerBed);

export function carriedDragonBeds(bot: Bot): number {
  return bot.inventory.items().reduce((total, item) => total + (item.name.endsWith("_bed") ? item.count : 0), 0);
}

export function hasDragonStationPickaxe(bot: Bot): boolean {
  return bot.inventory.items().some(item => item.name === "diamond_pickaxe" || item.name === "netherite_pickaxe");
}

export function carriedAutoEdibleFood(bot: Bot) {
  return bot.inventory.items().reduce((total, item) => total + (bot.registry.foodsByName[item.name] && !REFLEX_AVOIDED_FOODS.has(item.name) ? item.count : 0), 0);
}

const wornSlots = { helmet: 5, chestplate: 6, leggings: 7, boots: 8, offhand: 45 } as const;

function scaffoldStock(bot: Bot): number {
  const scaffold = new Set(scaffoldBlockNames(bot).filter(name => isSafeScaffoldBlock(bot, name)));
  return bot.inventory.items().reduce((total, item) => total + (scaffold.has(item.name) ? item.count : 0), 0);
}

function wears(bot: Bot, slot: keyof typeof wornSlots, names: readonly string[]): number {
  return Number(names.includes(bot.inventory.slots[wornSlots[slot]]?.name ?? ""));
}

export function hardcoreNetherSupplies(bot: Bot) {
  return [
    { recommendation: "Worn diamond-or-netherite chestplate", carried: wears(bot, "chestplate", ["diamond_chestplate", "netherite_chestplate"]), required: 1 },
    { recommendation: "Worn diamond-or-netherite leggings", carried: wears(bot, "leggings", ["diamond_leggings", "netherite_leggings"]), required: 1 },
    { recommendation: "Worn golden boots", carried: wears(bot, "boots", ["golden_boots"]), required: 1 },
    { recommendation: "Scaffold blocks allowed by the navigation policy", carried: scaffoldStock(bot), required: 64 },
    { recommendation: "Auto-edible food items", carried: carriedAutoEdibleFood(bot), required: 16 },
    { recommendation: "Health", carried: Math.floor(bot.health), required: 18 },
  ];
}

export function hardcoreCrystalSupplies(bot: Bot) {
  return [
    { recommendation: "Bow for End crystals", carried: carriedCount(bot, "bow"), required: 1 },
    { recommendation: "Regular arrows", carried: carriedCount(bot, "arrow"), required: 32 },
    { recommendation: "Diamond-or-netherite sword", carried: carriedCount(bot, "diamond_sword") + carriedCount(bot, "netherite_sword"), required: 1 },
    { recommendation: "Diamond-or-netherite pickaxe", carried: Number(hasDragonStationPickaxe(bot)), required: 1 },
    { recommendation: "Scaffold blocks allowed by the navigation policy", carried: scaffoldStock(bot), required: 128 },
    { recommendation: "Auto-edible food items for the journey and fight", carried: carriedAutoEdibleFood(bot), required: 24 },
  ];
}

export function hardcoreEndSupplies(bot: Bot) {
  return [
    { recommendation: "Beds for the Ender Dragon", carried: carriedDragonBeds(bot), required: 12 },
    { recommendation: "Obsidian for the bed station", carried: carriedCount(bot, "obsidian"), required: 16 },
    { recommendation: "Diamond-or-netherite pickaxe for the bed station", carried: Number(hasDragonStationPickaxe(bot)), required: 1 },
    { recommendation: "Scaffold blocks allowed by the navigation policy",
      carried: scaffoldStock(bot), required: 64 },
    { recommendation: "Auto-edible food items for the journey and fight",
      carried: carriedAutoEdibleFood(bot), required: 16 },
  ];
}
