import type { Bot } from "mineflayer";
import { isSafeScaffoldBlock, scaffoldBlockNames } from "../navigation/mineflayer/movement-policy.js";
import { REFLEX_AVOIDED_FOODS } from "../world/food.js";
import { carriedCount } from "../world/watchers/inventory-count.js";

export const oneCycleBedMinimum = 8;

export function carriedDragonBeds(bot: Bot): number {
  return bot.inventory.items().reduce((total, item) => total + (item.name.endsWith("_bed") ? item.count : 0), 0);
}

export function hasDragonStationPickaxe(bot: Bot): boolean {
  return bot.inventory.items().some(item => item.name === "diamond_pickaxe" || item.name === "netherite_pickaxe");
}

export function carriedAutoEdibleFood(bot: Bot) {
  return bot.inventory.items().reduce((total, item) => total + (bot.registry.foodsByName[item.name] && !REFLEX_AVOIDED_FOODS.has(item.name) ? item.count : 0), 0);
}

export function hardcoreEndSupplies(bot: Bot) {
  const items = bot.inventory.items();
  const scaffold = new Set(scaffoldBlockNames(bot).filter(name => isSafeScaffoldBlock(bot, name)));
  return [
    { recommendation: "Beds for the Ender Dragon", carried: carriedDragonBeds(bot), required: 12 },
    { recommendation: "Obsidian for the bed station", carried: carriedCount(bot, "obsidian"), required: 16 },
    { recommendation: "Diamond-or-netherite pickaxe for the bed station", carried: Number(hasDragonStationPickaxe(bot)), required: 1 },
    { recommendation: "Scaffold blocks allowed by the navigation policy",
      carried: items.reduce((total, item) => total + (scaffold.has(item.name) ? item.count : 0), 0), required: 64 },
    { recommendation: "Auto-edible food items for the journey and fight",
      carried: carriedAutoEdibleFood(bot), required: 16 },
  ];
}
