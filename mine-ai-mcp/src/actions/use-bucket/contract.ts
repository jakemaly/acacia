import { z } from "zod";
import { actionResultSchema } from "../action.js";
import { wholeCell } from "../cell.js";

export const USE_BUCKET = "use_bucket" as const;
export const USE_BUCKET_DESCRIPTION =
  "Fill a carried bucket from a water or lava source, or pour a full bucket into one exact cell. " +
  "Filling needs dry, supported ground with a clear ray to the source. Choose a source in reach of a dry bank. " +
  "Without coordinates the bot considers up to 256 nearby loaded sources within 64 blocks horizontally. " +
  "It explores for a bounded time if that search finds none. A named flowing cell can resolve to a source within a few cells. " +
  "The action verifies both the bucket and the world changed. To obtain obsidian, ask collect_block for it while carrying a water bucket.";

export const bucketLiquidSchema = z.enum(["water", "lava"]);
export type BucketLiquid = z.output<typeof bucketLiquidSchema>;

const coordinate = (axis: string) =>
  z.number().int().safe().describe(`Absolute ${axis} coordinate of the target cell.`);

export const useBucketInputSchema = z.strictObject({
  action: z
    .enum(["fill", "pour"])
    .describe("Filling scoops a source from dry, supported ground. Pouring empties a full bucket into the named cell."),
  liquid: bucketLiquidSchema
    .default("water")
    .describe("Which liquid to scoop, or which full bucket to pour. Defaults to water."),
  x: coordinate("X").optional(),
  y: coordinate("Y").optional(),
  z: coordinate("Z").optional(),
}).superRefine(wholeCell("A target cell needs all three of x, y, and z."));

export interface BucketCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type UseBucketRequest =
  | { readonly action: "fill"; readonly liquid: BucketLiquid; readonly cell: BucketCell | null }
  | { readonly action: "pour"; readonly liquid: BucketLiquid; readonly cell: BucketCell };

export function parseUseBucketRequest(input: unknown): UseBucketRequest {
  const value = useBucketInputSchema.parse(input ?? {});
  const cell = value.x !== undefined && value.y !== undefined && value.z !== undefined
    ? { x: value.x, y: value.y, z: value.z }
    : null;
  if (value.action === "pour") {
    if (!cell) throw new Error("pour needs the x, y, and z of the cell the liquid should end up in.");
    return { action: "pour", liquid: value.liquid, cell };
  }
  return { action: "fill", liquid: value.liquid, cell };
}

const positionSchema = z.strictObject({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

export const bucketUseEvidenceSchema = z.strictObject({
  dimension: z.string(),
  action: z.enum(["fill", "pour"]),
  liquid: bucketLiquidSchema,
  target: positionSchema.nullable(),
  targetBefore: z.string().nullable(),
  targetAfter: z.string().nullable(),
  aimedAt: positionSchema.optional(),
  heldBefore: z.string().nullable(),
  heldAfter: z.string().nullable(),
  obsidianFormed: z.number().int().nonnegative(),
  cobblestoneFormed: z.number().int().nonnegative(),
  used: z.boolean(),
  explored: z.boolean().optional(),
});

export const useBucketResultSchema = actionResultSchema({
  bucket: bucketUseEvidenceSchema,
});

export type BucketUseEvidence = z.output<typeof bucketUseEvidenceSchema>;
export type UseBucketResult = z.output<typeof useBucketResultSchema>;

export const useBucketOutcomes = {
  noBucket: (name: string) => `[BUCKET_MISSING] Bot inventory holds no ${name}.`,
  noSource: (liquid: string, explored: string | null) =>
    `[BUCKET_NO_SOURCE] No ${liquid} source in any loaded column` +
    (explored ? `, and exploring found none (${explored})` : "") +
    "; explore the frontier, or move, and try again.",
  notASource: (liquid: string, found: string) =>
    `[BUCKET_NOT_A_SOURCE] The named cell holds ${found}, not a ${liquid} source; a bucket only scoops sources.`,
  routeStopped: (reason: string) => `[BUCKET_UNREACHABLE] Pathfinder could not reach the target: ${reason}.`,
  targetUnloaded: "[BUCKET_TARGET_UNLOADED] The target cell was not loaded after navigation.",
  targetOccupied: (name: string) =>
    `[BUCKET_TARGET_OCCUPIED] The target cell holds ${name}; a bucket pours only into air or something a liquid replaces.`,
  noFace: "[BUCKET_NO_FACE] No solid block beside the target cell faces the bot, so there is nothing to pour against.",
  failed: (reason: string) => `[BUCKET_FAILED] The bucket use did not take effect: ${reason}`,
  noLineOfSight:
    "[BUCKET_NO_LINE_OF_SIGHT] After navigation, no source was visible within bucket reach from supported dry ground above it. No bucket use was attempted.",
} as const;
