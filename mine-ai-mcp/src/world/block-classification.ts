import type { Bot } from "mineflayer";
import { blockClass } from "./block-class.js";

export type WorldBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

export interface NamedBlock {
  readonly name: string;
}

export interface ClassifiedBlock extends NamedBlock {
  readonly boundingBox: "block" | "empty";
}

const AIR_BLOCKS = new Set(["air", "cave_air", "void_air"]);
const LIQUID_BLOCKS = new Set(["water", "lava", "bubble_column"]);
const REPLACEABLE_PLANTS = new Set([
  "short_grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "warped_roots",
  "crimson_roots",
  "nether_sprouts",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "wither_rose",
  "vine",
  "glow_lichen",
  "leaf_litter",
  "snow",
]);

export function isAir(block: NamedBlock | null): boolean {
  return block !== null && AIR_BLOCKS.has(block.name);
}

export function isLiquid(block: NamedBlock | null): boolean {
  return block !== null && LIQUID_BLOCKS.has(block.name);
}

export function isReplaceableForPlacement(block: ClassifiedBlock | null): boolean {
  if (!block) return false;
  return (
    isAir(block) ||
    isLiquid(block) ||
    REPLACEABLE_PLANTS.has(block.name) ||
    block.name.endsWith("_flower") ||
    block.name.endsWith("_tulip")
  );
}

export function isDryPlacementSite(block: ClassifiedBlock | null): boolean {
  return isReplaceableForPlacement(block) && !isLiquid(block);
}

export function supportsFlatPlacement(block: ClassifiedBlock | null): boolean {
  return block?.boundingBox === "block";
}

export function isFullCubeBlockItem(bot: Pick<Bot, "registry">, name: string): boolean {
  const definition = bot.registry.blocksByName[name];
  if (!definition || !bot.registry.itemsByName[name]) return false;
  const shapes = blockClass(bot).fromStateId(definition.defaultState, 0).shapes;
  const shape = shapes[0];
  return shapes.length === 1 && shape !== undefined &&
    shape.every((value, index) => value === (index < 3 ? 0 : 1));
}

export interface MineableBlock extends NamedBlock {
  readonly diggable?: boolean;
}

export function plausibleToBreak(block: MineableBlock | null): boolean {
  return block !== null && block.diggable !== false && !isLiquid(block);
}

const DAMAGING = new Set([
  "magma_block",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "cactus",
  "sweet_berry_bush",
  "wither_rose",
  "powder_snow",
]);

export function damagesOnContact(name: string): boolean {
  return name === "lava" || DAMAGING.has(name);
}
