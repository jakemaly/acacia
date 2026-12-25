import { enchantmentsOf } from "../../world/enchantments.js";
import type { Bot } from "mineflayer";
import { blockClass } from "../../world/block-class.js";

const ORDINARY_BREAK_DROP_OVERRIDES: Readonly<Record<string, string>> = {
  short_grass: "wheat_seeds",
  tall_grass: "wheat_seeds",
  fern: "wheat_seeds",
  large_fern: "wheat_seeds",
  cobweb: "string",
};

export function blockMatchesSelector(blockName: string, selector: string): boolean {
  if (selector === "log" || selector === "logs") return blockName.endsWith("_log");
  return blockName === selector || (selector.endsWith("_ore") && blockName === `deepslate_${selector}`);
}

export function matureNetherWartStates(bot: Bot): ReadonlySet<number> {
  const wart = bot.registry.blocksByName.nether_wart;
  const values = wart?.states?.find((state) => state.name === "age")?.values;
  if (!wart || !values?.length) return new Set();
  const ages = values.map(Number);
  if (ages.some((age) => !Number.isInteger(age))) return new Set();
  const maximum = Math.max(...ages);
  const Block = blockClass(bot);
  const states = new Set<number>();
  for (let id = wart.minStateId; id <= wart.maxStateId; id++) {
    if (Number(Block.fromStateId(id, 0).getProperties().age) === maximum) states.add(id);
  }
  return states;
}

function registryDropId(drop: unknown): number | null {
  if (typeof drop === "number") return drop;
  if (!drop || typeof drop !== "object") return null;
  const value = (drop as { drop?: number | { id?: number } }).drop;
  if (typeof value === "number") return value;
  return typeof value?.id === "number" ? value.id : null;
}

export function possibleCollectionProduct(bot: Bot, selector: string, itemName: string): boolean {
  if (!bot.registry.itemsByName[itemName]) return false;
  return Object.keys(bot.registry.blocksByName).some((name) => {
    if (!blockMatchesSelector(name, selector)) return false;
    if (ORDINARY_BREAK_DROP_OVERRIDES[name] === itemName) return true;
    if (bot.registry.blockLoot[name]?.drops.some((drop) => drop.item === itemName)) return true;
    return (bot.registry.blocksByName[name]?.drops ?? []).some((drop) => {
      const id = registryDropId(drop);
      return id !== null && bot.registry.items[id]?.name === itemName;
    });
  });
}

export function expectedDropName(bot: Bot, blockName: string): string {
  const ordinaryBreakDrop = ORDINARY_BREAK_DROP_OVERRIDES[blockName];
  if (ordinaryBreakDrop) return ordinaryBreakDrop;

  const silkTouch = enchantmentsOf(bot, bot.heldItem).some((enchantment) => enchantment.name === "silk_touch");
  const loot = bot.registry.blockLoot[blockName]?.drops.find((drop) => {
    if (drop.silkTouch) return silkTouch;
    if (drop.noSilkTouch) return !silkTouch;
    return true;
  });
  if (loot) return loot.item;

  const firstDrop = bot.registry.blocksByName[blockName]?.drops?.[0];
  const itemId = registryDropId(firstDrop);
  return (itemId === null ? null : bot.registry.items[itemId]?.name) ?? blockName;
}

export function inventoryCounts(bot: Bot): Record<string, number> {
  return bot.inventory.items().reduce<Record<string, number>>((counts, item) => {
    counts[item.name] = (counts[item.name] || 0) + item.count;
    return counts;
  }, {});
}

export function inventoryGains(
  bot: Bot,
  before: Readonly<Record<string, number>>,
  itemNames: Iterable<string>,
): Record<string, number> {
  const current = inventoryCounts(bot);
  return [...new Set(itemNames)].sort().reduce<Record<string, number>>((gains, itemName) => {
    const gained = Math.max(0, (current[itemName] || 0) - (before[itemName] || 0));
    if (gained > 0) gains[itemName] = gained;
    return gains;
  }, {});
}
