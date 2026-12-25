import { z } from "zod";
import { actionResultSchema } from "../action.js";
import {
  craftingOutcomes,
  craftPlanEvidenceSchema,
  craftingRequestInputSchema,
  parseCraftingRequest,
  type CraftMaterial,
  type CraftingRequest,
} from "../crafting.js";
import { temporaryWorkstationInputSchema, workstationEvidenceSchema } from "../temporary-workstation.js";
import { EQUIPMENT_DESTINATIONS, equipEvidenceSchema, type EquipRequestItem } from "../equip/contract.js";

export { craftMaterialSchema, craftPlanEvidenceSchema, craftStepSchema } from "../crafting.js";
export type { CraftMaterial, CraftPlanEvidence, CraftStep, RequestedCraftItem } from "../crafting.js";

export const CRAFT_ITEM = "craft_item" as const;
export const CRAFT_ITEM_DESCRIPTION =
  "Recursively craft the requested new items from one shared inventory plan. Optional equip_to equips one carried copy in that destination after the batch confirms, choosing the least-worn copy of a durable item. For example, craft two shields with equip_to=off-hand to carry a spare. When a recipe needs a crafting table and none is in reach, a carried one is placed beside the bot. With temporary_workstation=true, requires a carried table and recovers it after the whole batch. Does not gather materials.";

export const craftItemInputSchema = craftingRequestInputSchema.extend({
  items: z.array(craftingRequestInputSchema.shape.items.element.extend({
    equip_to: z.enum(EQUIPMENT_DESTINATIONS).optional().describe(
      "Final slot for one carried copy after the batch completes. Durable items use the least-worn compatible copy. Each destination and item may be selected once.",
    ),
  })).min(1).refine((items) => {
    const equipped = items.filter((item) => item.equip_to !== undefined);
    return new Set(equipped.map((item) => item.equip_to)).size === equipped.length;
  }, "Two items cannot request the same equipment destination.").refine((items) => {
    const equipped = items.filter((item) => item.equip_to !== undefined);
    return new Set(equipped.map((item) => item.item_name)).size === equipped.length;
  }, "An item type cannot request multiple equipment destinations."),
  temporary_workstation: temporaryWorkstationInputSchema,
});
export interface CraftItemRequest extends CraftingRequest {
  readonly temporaryWorkstation?: boolean;
  readonly equipItems?: readonly EquipRequestItem[];
}

export const craftedItemEvidenceSchema = z.strictObject({
  item: z.string(),
  requested: z.number().int().positive(),
  gained: z.number().int().nonnegative(),
  usedForWorkstation: z.number().int().nonnegative(),
  inventoryBefore: z.number().int().nonnegative(),
  inventoryAfter: z.number().int().nonnegative(),
  confirmed: z.boolean(),
});

export const craftEvidenceSchema = z.strictObject({
  items: z.array(craftedItemEvidenceSchema).min(1),
  completedSteps: z.number().int().nonnegative(),
  plan: craftPlanEvidenceSchema.optional(),
  craftingTablePlaced: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
});

export type CraftedItemEvidence = z.output<typeof craftedItemEvidenceSchema>;
export type CraftEvidence = z.output<typeof craftEvidenceSchema>;

export const craftItemResultSchema = actionResultSchema({
  craft: craftEvidenceSchema,
  workstation: workstationEvidenceSchema.optional(),
  equip: equipEvidenceSchema.optional(),
});
export type CraftItemResult = z.output<typeof craftItemResultSchema>;

export const craftItemOutcomes = {
  ...craftingOutcomes,
  uncraftable: (items: readonly string[]) =>
    `[ITEMS_NOT_CRAFTABLE] Minecraft has no crafting recipe for: ${items.join(", ")}.`,
  missingMaterials: (materials: readonly CraftMaterial[]) =>
    `[CRAFT_MATERIALS_MISSING] Missing leaf materials: ${materials.map(({ item, count }) => `${item} x${count}`).join(", ")}.`,
  craftingTableRequired:
    "[CRAFTING_TABLE_REQUIRED] This recipe batch needs a crafting table within the bot's four-block interaction reach; none is in reach and no carried one could be placed beside the bot.",
  executionFailed: (cause: unknown) =>
    `[CRAFT_EXECUTION_FAILED] Mineflayer stopped while executing the selected recipe batch: ${cause instanceof Error ? cause.message : String(cause)}`,
  resultNotObserved: (items: readonly CraftedItemEvidence[]) =>
    `[CRAFT_RESULTS_NOT_OBSERVED] The selected recipe batch finished without the requested gains: ${items.map(({ item, gained, requested }) => `${item} ${gained}/${requested}`).join(", ")}.`,
} as const;

export function parseCraftItemRequest(input: unknown): CraftItemRequest {
  const { temporary_workstation, items } = craftItemInputSchema.parse(input ?? {});
  const equipItems = items.flatMap(({ item_name, equip_to }) =>
    equip_to === undefined ? [] : [{ itemName: item_name, destination: equip_to }]);
  return {
    ...parseCraftingRequest({ items: items.map(({ item_name, count }) => ({ item_name, count })) }),
    ...(equipItems.length > 0 && { equipItems }),
    ...(temporary_workstation !== undefined && { temporaryWorkstation: temporary_workstation }),
  };
}
