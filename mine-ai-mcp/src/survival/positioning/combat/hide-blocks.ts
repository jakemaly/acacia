import type { Bot } from "mineflayer";

type Item = ReturnType<Bot["inventory"]["items"]>[number];

const HIDE_CAP_BLOCKS: readonly string[] = [
  "cobblestone",
  "dirt",
  "cobbled_deepslate",
  "end_stone",
  "stone",
  "blackstone",
  "basalt",
  "netherrack",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
];

export const DRAGON_PROTECTION_BLOCKS: readonly string[] = ["end_stone", "obsidian", "bedrock"];


export function capBlock(bot: Bot, names: readonly string[] = HIDE_CAP_BLOCKS): Item | null {
  const items = bot.inventory.items();
  for (const name of names) {
    const item = items.find((candidate) => candidate.name === name);
    if (item) return item;
  }
  return null;
}


export function countCapBlocks(bot: Bot, names: readonly string[] = HIDE_CAP_BLOCKS): number {
  return bot.inventory
    .items()
    .filter((candidate) => names.includes(candidate.name))
    .reduce((total, item) => total + item.count, 0);
}
