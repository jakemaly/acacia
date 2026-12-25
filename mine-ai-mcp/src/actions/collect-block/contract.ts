import type { Vec3 } from "vec3";
import { z } from "zod";
import type { BlockColour } from "@aibengineering/minecraft-block-highlighter";
import { actionResultSchema } from "../action.js";
import { wholeCell } from "../cell.js";
import { registryNameSchema } from "../registry-name.js";
import { asVec3, type Position3 } from "../../utils/index.js";


export const COLLECT_BLOCK = "collect_block" as const;
export const COLLECT_BLOCK_DESCRIPTION =
  "Collect matching blocks by searching loaded columns, reaching, digging, and settling one target at a time. " +
  "Without x/y/z it mines the closest matching blocks it can reach, wherever they are, including blocks the bot placed itself; " +
  "reposition with navigate first if you want blocks from a particular area. " +
  "The best carried tool for each block is equipped automatically, so equip is not needed first. " +
  "By default a required tool-tier loss stops with partial progress; on_tool_loss=continue keeps mining with the remaining tool. " +
  "The response lists every cell broken and its distance from where the run started. " +
  "Water beside or above a target is harmless; lava is closed with a carried block before the break, so collecting obsidian means carrying cobblestone, and a target that cannot be taken says why in numbers. " +
  "Obsidian is the one block the bot makes rather than finds: ask for it while carrying a water bucket and, with no obsidian loaded, the process walks to lava, pours, scoops the water back, and mines what formed. " +
  "Name the block to break; optionally set item_name to count only one exact product, such as flint from gravel. The product must be a possible registry drop, and the count is a net inventory gain, not a guarantee of drop provenance. " +
  "Cobblestone and cobbled_deepslate are the no-silk-touch drops of stone and deepslate, which are almost everywhere underground, while naturally placed cobblestone is structure-bound and most often the walls of a dungeon around a spawner. " +
  "For general collection tasks, prefer count greater than 1 without an exact x/y/z target; use exact coordinates only when that specific block matters. " +
  "With exact coordinates, omit count or set it to 1; larger counts are rejected.";
export const MAX_COLLECT_BLOCKS = 32;
export const NON_MINEABLE_FLUIDS = new Set(["water", "lava", "bubble_column"]);
export const MAX_EXTRA_BREAKS = 4;
const FLINT_DROP_CHANCE = 0.1;
const CHANCE_DROP_MARGIN = 2;

export function breakBudget(requested: number, itemName?: string): number {
  const expected = itemName === "flint" ? Math.ceil((requested + 1) * CHANCE_DROP_MARGIN / FLINT_DROP_CHANCE) : requested;
  return expected + MAX_EXTRA_BREAKS;
}

export const HIGHLIGHT_COLOURS = {
  candidate: "#ffaa0d",
  accepted: "#33ff61",
  rejected: "#ff2914",
  approach: "#1f8cff",
  dig: "#ff381a",
  drop: "#38ff59",
} as const satisfies Record<string, BlockColour>;


export function cellLabel(position: Position3): string {
  return `${position.x},${position.y},${position.z}`;
}

export function decimal(value: number): number {
  return Number(value.toFixed(1));
}

function describeItems(itemNames: readonly string[]): string {
  const names = [...new Set(itemNames)].sort();
  if (names.length > 3) return `any of the ${names.length} matching items`;
  return names.join(" or ") || "a matching item";
}

export const outcomes = {
  coordinatesTogether: "x, y, and z must be provided together.",
  exactTargetCount: "Exact coordinates select one block. Omit count or set it to 1. To collect multiple blocks, omit x, y, and z.",
  notMineable: (blockName: string) => `${blockName} is not a mineable block.`,
  bridgeDeck: "The block hangs in open air as a bridge deck; breaking it removes footing.",
  invalidTarget: "block_name must identify a block after the optional minecraft: prefix.",
  invalidProduct: (item: string, block: string) => `[COLLECT_ITEM_NOT_DROPPED] ${item} is not a known possible drop of ${block}.`,
  targetMismatch: (position: Position3, observedName: string, selector: string) =>
    `[COLLECT_TARGET_MISMATCH] The requested cell at ${cellLabel(position)} is ${observedName}, not ${selector}.`,
  targetsUnreachable: (selector: string, reason: string) =>
    `[NO_REACHABLE_MATCHING_TARGETS] Every loaded ${selector} block was found but none could be reached. Last routing stop: ${reason}`,
  noLoadedTargets: (selector: string) => `[NO_LOADED_MATCHING_TARGETS] Observed 0 loaded ${selector} blocks.`,
  unmineable: (blockName: string, position: Position3, reason: string) =>
    `[TARGET_UNMINEABLE] ${blockName} at ${cellLabel(position)} cannot be broken: ${reason}.`,
  dropAttemptsExhausted: (mined: number, collected: number, requested: number) =>
    `[DROP_RECOVERY_EXHAUSTED] Mined ${mined} blocks and collected ${collected} of the ${requested} requested; the rest were mined but never recovered, so collection stopped instead of mining indefinitely.`,
  inventoryFull: (totalSlots: number, itemNames: readonly string[]) =>
    `[INVENTORY_FULL] All ${totalSlots} inventory slots are occupied with no room in a stack of ${describeItems(itemNames)}; allow_full_inventory=false.`,
  incomplete: "[COLLECTION_INCOMPLETE] Collection stopped before the requested inventory gain was observed.",
  progress: (reason: string, gained: number, requested: number, blocksBroken: number) =>
    `${reason} Broke ${blocksBroken} matching block${blocksBroken === 1 ? "" : "s"}; inventory gained ${gained}/${requested} requested items.`,
} as const;


const collectBlockSelectorSchema = z
  .string()
  .trim()
  .min(1)
  .transform((blockName, context) => {
    const selector = blockName.toLowerCase().replace(/^minecraft:/, "");
    if (!selector) {
      context.addIssue({ code: "custom", message: outcomes.invalidTarget });
      return z.NEVER;
    }
    if (NON_MINEABLE_FLUIDS.has(selector)) {
      context.addIssue({ code: "custom", message: outcomes.notMineable(blockName) });
      return z.NEVER;
    }
    return selector;
  })
  .describe("Exact Minecraft block name, or logs for any log block. Nether wart collection targets mature plants.");

export const collectBlockInputSchema = z
  .strictObject({
    block_name: collectBlockSelectorSchema,
    item_name: registryNameSchema.optional().describe("Count only this exact item among the selected block's possible drops, for example flint from gravel. Omit to count the usual matching drops."),
    count: z.number().int().min(1).max(MAX_COLLECT_BLOCKS).default(1)
      .describe("Number of item drops to collect. With exact x/y/z coordinates, omit count or set it to 1."),
    x: z.number().int().optional().describe("Exact target block x; provide x, y, and z together."),
    y: z.number().int().optional().describe("Exact target block y; provide x, y, and z together."),
    z: z.number().int().optional().describe("Exact target block z; provide x, y, and z together."),
    scaffold: z
      .boolean()
      .default(true)
      .describe("Allow carried dirt, cobblestone, netherrack, or basalt to reach the target."),
    allow_full_inventory: z
      .boolean()
      .default(false)
      .describe(
        "Allow breaking even when no inventory space for the requested drops is observed; drops may remain in the world.",
      ),
    on_tool_loss: z.enum(["stop", "continue"]).default("stop")
      .describe("Stop with partial progress when the best required tool tier drops, or continue the same collection with the remaining tool."),
  })
  .superRefine(wholeCell(outcomes.coordinatesTogether))
  .superRefine((value, context) => {
    if (value.x !== undefined && value.y !== undefined && value.z !== undefined && value.count !== 1) {
      context.addIssue({ code: "custom", path: ["count"], message: outcomes.exactTargetCount });
    }
  });

export interface CollectBlockRequest {
  selector: string;
  itemName?: string;
  requested: number;
  exactTarget: Vec3 | null;
  scaffolding: boolean;
  allowFullInventory: boolean;
  onToolLoss: "stop" | "continue";
}

export function parseCollectBlockRequest(input: unknown): CollectBlockRequest {
  const value = collectBlockInputSchema.parse(input ?? {});
  const exactTarget =
    value.x === undefined || value.y === undefined || value.z === undefined
      ? null
      : asVec3({ x: value.x, y: value.y, z: value.z });
  return {
    selector: value.block_name,
    ...(value.item_name !== undefined && { itemName: value.item_name }),
    requested: value.count,
    exactTarget,
    scaffolding: value.scaffold,
    allowFullInventory: value.allow_full_inventory,
    onToolLoss: value.on_tool_loss,
  };
}

const brokenCellSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
  distanceFromStart: z.number().nonnegative(),
});

const collectionEvidenceSchema = z.strictObject({
  requested: z.number().int().nonnegative(),
  gained: z.number().int().nonnegative(),
  gainedByItem: z.record(z.string(), z.number().int().nonnegative()),
  blocksBroken: z.number().int().nonnegative(),
  brokenAt: z.array(brokenCellSchema),
});

export type BrokenCell = z.output<typeof brokenCellSchema>;

export const collectBlockResultSchema = actionResultSchema({
  collected: collectionEvidenceSchema,
});

export type CollectBlockResult = z.output<typeof collectBlockResultSchema>;
