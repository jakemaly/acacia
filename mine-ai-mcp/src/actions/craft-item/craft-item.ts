import { craftCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import { planCraftingFromInventory, type CraftPreparation, type CraftTarget } from "../../utils/craft-plan.js";
import type { Position3 } from "../../utils/index.js";
import { executeCraftPlan } from "../../world/procedures/crafting.js";
import { carriedCount, settledNow, settleInventoryMinimum, type SettledInventoryCount } from "../../world/index.js";
import { defineAction, type ActionContext } from "../action.js";
import { equipOutcomes, type EquipEvidence, type EquipRequestItem } from "../equip/contract.js";
import { equip, equipmentSlots, formatEquipEvidence } from "../equip/equip.js";
import { markdownCodeBlock, unconfirmedCount } from "../markdown.js";
import { formatWorkstation, useTemporaryWorkstation, workstationOperations } from "../temporary-workstation.js";
import {
  craftItemOutcomes,
  parseCraftItemRequest,
  CRAFT_ITEM,
  CRAFT_ITEM_DESCRIPTION,
  craftItemInputSchema,
  craftItemResultSchema,
  type CraftEvidence,
  type CraftItemRequest,
  type CraftItemResult,
} from "./contract.js";
import { prepareCraftingStation } from "./crafting-station.js";
import type { WorldBlock } from "../../world/block-classification.js";

type FailedCraftPreparation = Exclude<CraftPreparation, { readonly kind: "ready" }>;

export interface CraftItemOptions {
  readonly inventorySettleMs?: number;
}

interface ResolvedCraftItem extends CraftTarget {
  readonly inventoryBefore: number;
}

interface CraftItemObservation {
  readonly item: string;
  readonly requested: number;
  readonly inventoryBefore: number;
  readonly after?: SettledInventoryCount;
  readonly usedForWorkstation?: number;
}

interface CraftEvidenceInput {
  readonly items: readonly CraftItemObservation[];
  readonly completedSteps?: number;
  readonly preparation?: CraftPreparation;
  readonly craftingTablePlaced?: Position3;
}

function craftEvidence({
  items,
  completedSteps = 0,
  preparation,
  craftingTablePlaced,
}: CraftEvidenceInput): CraftEvidence {
  return {
    ...(craftingTablePlaced ? { craftingTablePlaced } : {}),
    items: items.map(
      ({
        item,
        requested,
        inventoryBefore,
        after = { count: inventoryBefore, confirmed: true },
        usedForWorkstation = 0,
      }) => ({
        item,
        requested,
        gained: Math.max(0, after.count - inventoryBefore + usedForWorkstation),
        usedForWorkstation,
        inventoryBefore,
        inventoryAfter: after.count,
        confirmed: after.confirmed,
      }),
    ),
    completedSteps,
    plan: preparation?.plan,
  };
}

function preparationFailureResult(
  preparation: FailedCraftPreparation,
  evidence: CraftEvidenceInput,
): Extract<CraftItemResult, { status: "failed" }> {
  let error: string;

  switch (preparation.kind) {
    case "uncraftable":
      error = craftItemOutcomes.uncraftable(preparation.items);
      break;
    case "missing_materials":
      error = craftItemOutcomes.missingMaterials(preparation.plan.missingMaterials);
      break;
    case "planner_failed":
      error = craftItemOutcomes.plannerFailed(preparation.items);
      break;
  }

  return {
    status: "failed",
    error,
    craft: craftEvidence({ ...evidence, preparation }),
  };
}

function selectCraftEquipment(bot: Bot, request: EquipRequestItem): EquipRequestItem {
  const maxDurability = bot.registry.itemsByName[request.itemName]?.maxDurability;
  if (!maxDurability || request.sourceSlot !== undefined) return request;

  const wearAt = (slot: number) => {
    const item = bot.inventory.slots[slot];
    const wear = item?.durabilityUsed;
    return item?.name === request.itemName && wear != null && wear >= 0 && wear < maxDurability
      ? wear : Infinity;
  };

  let sourceSlot = bot.getEquipmentDestSlot(request.destination);
  let wear = wearAt(sourceSlot);
  for (let slot = bot.inventory.inventoryStart; slot < bot.inventory.inventoryEnd; slot++) {
    const candidateWear = wearAt(slot);
    if (candidateWear >= wear) continue;
    sourceSlot = slot;
    wear = candidateWear;
  }
  return Number.isFinite(wear) ? { ...request, sourceSlot } : request;
}

function selectedEquipmentObserved(bot: Bot, entry: EquipEvidence["equipped"][number]): boolean {
  const item = entry.destination === "hand" ? bot.heldItem : bot.inventory.slots[bot.getEquipmentDestSlot(entry.destination)];
  return entry.equipped && item?.name === entry.item &&
    (entry.durabilityUsed == null || item.durabilityUsed === entry.durabilityUsed);
}

function observeCraftProgress(context: ActionContext, bot: Bot, request: CraftItemRequest) {
  const items = request.items.map(({ itemName, count }) => ({ item: itemName, requested: count, initial: carriedCount(bot, itemName) }));
  const observeItems = () => items.map((item) => {
    const current = carriedCount(bot, item.item);
    return { ...item, current, gained: current - item.initial };
  });
  let crafted: ReturnType<typeof observeItems> | undefined;
  let equipment: EquipEvidence["equipped"] | undefined;
  context.observeProgress?.(() => {
    const checkpoint = craftCheckpointSchema.parse({ phase: crafted ? "equipping" : "crafting", items: crafted ?? observeItems() });
    const equipped = !request.equipItems?.length || equipment?.every((entry) => selectedEquipmentObserved(bot, entry)) === true;
    return {
      baseline: items,
      checkpoint,
      completion: {
        kind: "current",
        observed: equipped && (crafted !== undefined || checkpoint.items.every((item) => item.gained >= item.requested)),
        owes: request.equipItems
          ? "All recipe gains confirmed and the requested equipment slots observed."
          : "All requested net item gains are still carried after crafting and workstation cleanup.",
      },
    };
  });
  return {
    beginEquipping: () => { crafted = observeItems(); },
    settleEquipment: (entries: EquipEvidence["equipped"]) => { equipment = entries; },
  };
}

export async function craftItem(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CraftItemRequest,
  context: ActionContext,
  options: CraftItemOptions = {},
): Promise<CraftItemResult> {
  const progress = observeCraftProgress(context, bot, request);
  const result = request.temporaryWorkstation
    ? await craftAtTemporaryStation(bot, navigation, request, context, options)
    : await craftBatch(bot, request, context, options);
  if (result.status !== "succeeded" || !request.equipItems?.length) return result;

  progress.beginEquipping();
  const swapped: EquipEvidence["equipped"] = [];
  for (const item of request.equipItems) {
    const { equip: evidence } = await equip(bot, { items: [selectCraftEquipment(bot, item)] }, { signal: context.signal });
    swapped.push(...evidence.equipped);
  }
  context.signal?.throwIfAborted();
  const equipped = swapped.map((entry) =>
    !entry.equipped || selectedEquipmentObserved(bot, entry)
      ? entry
      : { ...entry, equipped: false, error: equipOutcomes.notObserved(entry.item, entry.destination) });
  const failed = equipped.filter((entry) => !entry.equipped).length;
  progress.settleEquipment(equipped);
  const evidence = { equipped, equipment: equipmentSlots(bot) };
  return failed === 0
    ? { ...result, equip: evidence }
    : { ...result, status: "partial", error: equipOutcomes.incomplete(failed, equipped.length), equip: evidence };
}

async function craftAtTemporaryStation(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CraftItemRequest,
  context: ActionContext,
  options: CraftItemOptions,
): Promise<CraftItemResult> {
  const tablesBefore = carriedCount(bot, "crafting_table");
  const result = await useTemporaryWorkstation(
    bot,
    "crafting_table",
    context,
    workstationOperations(bot, navigation),
    (table) => craftBatch(bot, request, context, options, table),
    (error) => ({
      status: "failed",
      error,
      craft: craftEvidence({
        items: request.items.map(({ itemName, count }) => ({
          item: itemName,
          requested: count,
          inventoryBefore: carriedCount(bot, itemName),
        })),
      }),
    }),
  );
  if (result.workstation) {
    for (const item of result.craft.items) {
      if (item.item !== "crafting_table") continue;
      item.inventoryBefore = tablesBefore;
      item.inventoryAfter = carriedCount(bot, item.item);
      item.usedForWorkstation = result.workstation.recovered ? 0 : 1;
    }
    result.craft.craftingTablePlaced = result.workstation.position;
  }
  return result;
}

async function craftBatch(
  bot: Bot,
  request: CraftItemRequest,
  context: ActionContext,
  options: CraftItemOptions,
  providedTable?: WorldBlock,
): Promise<CraftItemResult> {
  context.signal?.throwIfAborted();
  const items: ResolvedCraftItem[] = [];
  const requestedItems: CraftItemObservation[] = [];
  const unknownItems: string[] = [];

  for (const requested of request.items) {
    const target = bot.registry.itemsByName[requested.itemName];
    if (!target) {
      unknownItems.push(requested.itemName);
      requestedItems.push({ item: requested.itemName, requested: requested.count, inventoryBefore: 0 });
      continue;
    }
    const inventoryBefore = carriedCount(bot, target.name);
    items.push({
      id: target.id,
      name: target.name,
      count: requested.count,
      inventoryBefore,
    });
    requestedItems.push({ item: target.name, requested: requested.count, inventoryBefore });
  }

  if (unknownItems.length > 0) {
    return {
      status: "failed",
      error: craftItemOutcomes.unknownItems(unknownItems),
      craft: craftEvidence({ items: requestedItems }),
    };
  }

  const initialPlan = planCraftingFromInventory(bot, items);
  if (initialPlan.kind !== "ready") return preparationFailureResult(initialPlan, { items: requestedItems });
  const station = providedTable
    ? { kind: "ready" as const, craftingTable: providedTable, usedCarriedTable: 0, craftingTablePlaced: undefined }
    : await prepareCraftingStation(bot, items, initialPlan.plan.requiresCraftingTable, {
      signal: context.signal,
      timeoutMs: options.inventorySettleMs,
    });
  if (station.kind === "plan_failed") {
    const failure = preparationFailureResult(station.preparation, { items: requestedItems });
    return {
      ...failure,
      error: `No crafting table is in reach or carried. The material estimate includes a separate table to place. ${failure.error}`,
    };
  }
  if (station.kind === "failed") {
    return {
      status: "failed",
      error: station.error,
      craft: craftEvidence({
        items: items.map(({ name, count, inventoryBefore }) => ({
          item: name,
          requested: count,
          inventoryBefore,
          after: settledNow(bot, name),
        })),
        preparation: initialPlan,
      }),
    };
  }
  const preparation = planCraftingFromInventory(bot, items);
  const { craftingTable, craftingTablePlaced, usedCarriedTable } = station;
  if (preparation.kind !== "ready") {
    return preparationFailureResult(preparation, {
      craftingTablePlaced,
      items: items.map(({ name, count, inventoryBefore }) => ({
        item: name,
        requested: count,
        inventoryBefore,
        after: settledNow(bot, name),
        usedForWorkstation: name === "crafting_table" ? usedCarriedTable : 0,
      })),
    });
  }
  const execution = await executeCraftPlan(bot, preparation.applications, craftingTable, context.signal);
  const settled = await Promise.all(
    items.map(async ({ name, count, inventoryBefore }) => ({
      item: name,
      requested: count,
      inventoryBefore,
      usedForWorkstation: name === "crafting_table" ? usedCarriedTable : 0,
      after: await settleInventoryMinimum(
        bot,
        name,
        inventoryBefore + count - (name === "crafting_table" ? usedCarriedTable : 0),
        { signal: context.signal, timeoutMs: options.inventorySettleMs },
      ),
    })),
  );
  const observed = craftEvidence({
    items: settled,
    completedSteps: execution.completedSteps,
    preparation,
    craftingTablePlaced,
  });

  if (execution.kind === "failed") {
    return {
      status: execution.completedSteps > 0 ? "partial" : "failed",
      error: craftItemOutcomes.executionFailed(execution.cause),
      craft: observed,
    };
  }

  const shortfalls = observed.items.filter(({ gained, requested }) => gained < requested);
  if (shortfalls.length > 0) {
    return {
      status: "partial",
      error: craftItemOutcomes.resultNotObserved(shortfalls),
      craft: observed,
    };
  }
  return { status: "succeeded", craft: observed };
}

export function formatCraftItemResult(result: CraftItemResult): string {
  const { craft } = result;
  const lines = [
    ...formatWorkstation(result.workstation),
    result.status === "succeeded"
      ? `Crafted all **${craft.items.length} requested item types** from the bot's inventory.`
      : `**Observed stop:** ${result.error}`,
    ...craft.items.map(
      ({ item, requested, gained, inventoryBefore, inventoryAfter, confirmed, usedForWorkstation }) =>
        `- ${item}: gained ${gained}/${requested}; inventory ${inventoryBefore} → ${inventoryAfter}${unconfirmedCount(confirmed)}${usedForWorkstation ? `; used ${usedForWorkstation} for the workstation` : ""}`,
    ),
    `- Recipe steps completed: ${craft.completedSteps}${craft.plan ? `/${craft.plan.steps.length}` : ""}`,
    ...(craft.craftingTablePlaced
      ? [
          `- Placed a carried crafting table at \`${craft.craftingTablePlaced.x}, ${craft.craftingTablePlaced.y}, ${craft.craftingTablePlaced.z}\` for this batch`,
        ]
      : []),
  ];
  if (craft.plan) {
    lines.push(`- Crafting table required: ${craft.plan.requiresCraftingTable}`);
    lines.push(
      `- Required leaf materials: ${craft.plan.requiredMaterials.length > 0 ? craft.plan.requiredMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ") : "none"}`,
    );
    lines.push(
      `- Carried leaf materials reserved: ${craft.plan.carriedMaterials.length > 0 ? craft.plan.carriedMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ") : "none"}`,
    );
    if (craft.plan.missingMaterials.length > 0) {
      lines.push(
        `- Missing leaves: ${craft.plan.missingMaterials.map(({ item, count }) => `${item} ×${count}`).join(", ")}`,
      );
    }
    lines.push("", "Selected recipe paths:", "", markdownCodeBlock(craft.plan.tree));
  }
  if (result.equip) lines.push("", ...formatEquipEvidence(result.equip));
  return lines.join("\n");
}

export function createCraftItemAction(bot: Bot, navigation: NavigationRuntime, options: CraftItemOptions = {}) {
  return defineAction({
    checkpointSchema: craftCheckpointSchema,
    name: CRAFT_ITEM,
    description: CRAFT_ITEM_DESCRIPTION,
    inputSchema: craftItemInputSchema,
    resultSchema: craftItemResultSchema,
    formatResult: formatCraftItemResult,
    execution: { kind: "task" },
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    parse: parseCraftItemRequest,
    execute: (request, context) => craftItem(bot, navigation, request, context, options),
  });
}
