import { z } from "zod";
import { actionResultSchema } from "../action.js";

export const FIRE_RESISTANCE = "fire_resistance";
export const FIRE_RESISTANCE_DESCRIPTION =
  "Brew 1–3 standard three-minute Fire Resistance potions at an exact placed brewing stand, or drink one carried standard Fire Resistance potion. " +
  "Brew uses water bottles, one nether wart, one magma cream, and up to one blaze powder for fuel. Provide water_source to fill carried glass bottles from that exact water source when needed. " +
  "Use resume=true with the same stand and count to continue a cancelled brew whose compatible bottles are still in the stand. Craft and place the stand separately. The drink operation takes no other arguments.";

const cell = z.strictObject({ x: z.number().int().safe(), y: z.number().int().safe(), z: z.number().int().safe() });

export const fireResistanceInputSchema = z.strictObject({
  operation: z.enum(["brew", "drink"]),
  stand: cell.optional().describe("Required for brew. Absolute coordinates of the placed brewing stand."),
  count: z.number().int().min(1).max(3).optional().describe("Bottles to brew. Defaults to one."),
  water_source: cell.optional().describe("Exact water source to fill missing bottles from, if needed."),
  resume: z.boolean().optional().describe("Continue an observed compatible batch left inside this stand."),
}).superRefine((value, context) => {
  if (value.operation === "brew" && !value.stand) {
    context.addIssue({ code: "custom", path: ["stand"], message: "brew requires an exact stand cell." });
  }
  if (value.operation === "drink") {
    for (const field of ["stand", "count", "water_source", "resume"] as const) {
      if (value[field] !== undefined) context.addIssue({ code: "custom", path: [field], message: `${field} is only used by brew.` });
    }
  }
});

export type FireResistanceCell = z.output<typeof cell>;
export type FireResistanceRequest = { operation: "drink" } | {
  operation: "brew";
  stand: FireResistanceCell;
  count: number;
  waterSource?: FireResistanceCell;
  resume: boolean;
};

export function parseFireResistance(input: unknown): FireResistanceRequest {
  const value = fireResistanceInputSchema.parse(input);
  return value.operation === "drink" ? { operation: "drink" } : {
    operation: "brew", stand: value.stand!, count: value.count ?? 1, waterSource: value.water_source, resume: value.resume ?? false,
  };
}

export const fireResistanceCheckpointSchema = z.strictObject({
  phase: z.enum(["filling", "opening_stand", "brewing_awkward", "brewing_fire_resistance", "retrieving", "drinking", "confirmed"]),
  ingredient: z.string().nullable(),
  brewTicks: z.number().int().nonnegative().nullable(),
  fuelCharges: z.number().int().nonnegative().nullable(),
  carried: z.number().int().nonnegative(),
});

export const fireResistanceResultSchema = actionResultSchema({ fireResistance: z.strictObject({
  operation: z.enum(["brew", "drink"]),
  stand: cell.nullable(),
  carriedBefore: z.number().int().nonnegative(), carriedAfter: z.number().int().nonnegative(),
  effectTicks: z.number().int().positive().nullable(),
}) });

export type FireResistanceCheckpoint = z.output<typeof fireResistanceCheckpointSchema>;
export type FireResistanceResult = z.output<typeof fireResistanceResultSchema>;
