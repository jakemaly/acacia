import { z } from "zod";
import { factsSchema } from "../../utils/facts.js";
import { actionResultSchema } from "../action.js";
import { buildStructureInputSchema, portalFrameRequestSchema } from "../build-structure/contract.js";
import { collectBlockInputSchema } from "../collect-block/contract.js";
import { craftItemInputSchema } from "../craft-item/contract.js";
import { equipInputSchema } from "../equip/contract.js";
import { exploreFrontierInputSchema } from "../explore-frontier/contract.js";
import { ENDERMAN_HUNT_RADIUS } from "../hunt-endermen-under-umbrella/contract.js";
import { huntMobInputSchema } from "../hunt-mob/contract.js";
import { locateStrongholdInputSchema } from "../locate-stronghold/contract.js";
import { navigateInputSchema } from "../navigate/contract.js";
import { registryNameSchema } from "../registry-name.js";
import { smeltItemInputSchema } from "../smelt-item/contract.js";

export const RUN_OBJECTIVE = "run_objective" as const;
export const RUN_OBJECTIVE_DESCRIPTION =
  "Complete one medium Minecraft objective while keeping the body and survival controller active. " +
  "Use journey for multiple observed waypoints; prepare for a workstation, resource batches, cooking, and equipment; mine for an expedition with an optional return; " +
  "build for construction; nether_portal to build and light a known frame or enter an existing lit portal from the Overworld or Nether; fortress_sortie to scout for fortress evidence, collect blaze rods, and return, or stay in the Nether to continue on another heading when a healthy search finds no fortress; " +
  `pearls for sheltered Enderman hunting within ${ENDERMAN_HUNT_RADIUS} blocks in 3D of the planned shelter, with up to two short walk-only relocations to observed building sites; ` +
  "stronghold for Eye-of-Ender search and optional activation/entry; dragon_fight builds and runs a bed one-cycle by default in Hardcore, with an explicit conventional strategy for crystal, bow, and perch combat. " +
  "Coordinates must be observed or known. On partial work or failure, change approach using the verified blocker and live state. " +
  "All count fields in collect/hunt/craft/smelt requests are new quantities; rods and pearls instead name desired carried totals.";

const cell = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const position = z.strictObject({ dimension: z.string(), x: z.number(), y: z.number(), z: z.number() });
const waypoints = z.array(navigateInputSchema).min(1).max(8);
const collect = z.array(collectBlockInputSchema).min(1).max(6);
const explore = z.array(exploreFrontierInputSchema).max(4).default([]);
export const dragonBedShape = {
  head: cell.describe("Bed head and explosion cell near the dragon's head during its approach or perch."),
  foot: cell.describe("Adjacent same-level bed foot; it must be reachable from the stance."),
  stance: cell.describe("Feet cell with obsidian or bedrock footing and full blast cover, with a reachable bed half."),
  wait_for_ticks: z.number().int().min(1).max(7200).default(320).describe("Maximum ticks to wait for a protected shot window."),
  one_cycle: z.boolean().default(false).describe("Try to kill the dragon with beds during one landing and departure. Ends without conventional fallback."),
  max_beds: z.number().int().min(1).max(12).default(8).describe("Maximum bed detonations in one_cycle mode."),
};

export const objectiveSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("journey"), waypoints }),
  z.strictObject({ kind: z.literal("prepare"), workstation: navigateInputSchema.optional(), gather: collect.optional(),
    hunt: huntMobInputSchema.optional(), smelt: smeltItemInputSchema.optional(), craft: craftItemInputSchema.optional(),
    equip: equipInputSchema.optional() }).refine(value => Boolean(value.gather || value.hunt || value.smelt || value.craft || value.equip),
    "Name supplies or a loadout to prepare."),
  z.strictObject({ kind: z.literal("mine"), approach: waypoints.optional(), targets: collect, return_to: navigateInputSchema.optional() }),
  z.strictObject({ kind: z.literal("build"), structure: buildStructureInputSchema }),
  z.strictObject({ kind: z.literal("nether_portal"), frame: portalFrameRequestSchema,
    mine_obsidian: z.boolean().default(false).describe("Collect the missing obsidian before making the frame."),
    enter: z.boolean().default(false), allow_low_supplies: z.boolean().default(false) }),
  z.strictObject({ kind: z.literal("fortress_sortie"), approach: waypoints.optional(), search: explore,
    camp_spawner: cell.optional().describe("An exact loaded spawner to camp; limits quarry and requested-drop admission to 16 blocks without limiting defense."),
    rods: z.number().int().min(1).max(32).optional().describe("Defaults to 8 in Hardcore and 15 in Survival."), return_portal: cell,
    max_hunt_ms: z.number().int().min(5_000).max(90_000).default(28_000).describe("Wall time for each hunt before trying another productive approach or leaving through the known portal."),
    observe_for_ms: z.number().int().min(1_000).max(60_000).default(12_000) }),
  z.strictObject({ kind: z.literal("pearls"), approach: waypoints.optional(),
    terrain_aware: z.boolean().default(false).describe("Allow the mobile collection controller on steep terrain. Each leg is limited to one pearl and 45 seconds."),
    search: explore.describe("Each search runs before its corresponding hunt attempt; failed searches do not hunt. With no searches, hunt locally."),
    pearls: z.number().int().min(1).max(32).default(15), shelter_block: registryNameSchema.default("cobblestone"),
    attempts: z.number().int().min(1).max(8).default(4).describe("Maximum attempts; with searches, each search consumes one attempt and at most one hunt follows it.") }),
  z.strictObject({ kind: z.literal("stronghold"), search_id: locateStrongholdInputSchema.shape.search_id,
    search_radius: locateStrongholdInputSchema.shape.search_radius.unwrap().max(256).default(128),
    access: z.array(cell).min(1).max(12).optional().describe("Observed, supported access cells through a known staircase or cave. Reached in order before portal activation, without digging or scaffolding."),
    excavate_access: z.boolean().default(false).describe("If the confirmed portal is below interaction range, use a bounded one-step-at-a-time staircase before activation."),
    continue_without_recommended_items: z.boolean().default(false), activate: z.boolean().default(false),
    enter: z.boolean().default(false), allow_low_supplies: z.boolean().default(false).describe("Survival-only End supply override."),
    allow_distant_respawn: z.boolean().default(false) }).refine(value => !value.enter || value.activate,
    "Enter requires checking and activating the frame."),
  z.strictObject({ kind: z.literal("dragon_fight"), approach: waypoints.optional(),
    strategy: z.enum(["one_cycle", "conventional"]).optional().describe("One-cycle builds a protected bed station beside the observed exit fountain and chains beds during each landing until the dragon dies or the beds run out. It leaves crystals intact. Defaults to one_cycle in Hardcore when no manual bed is given."),
    rounds: z.number().int().min(1).max(8).default(4),
    crystal_weapon: z.enum(["auto", "bow", "melee"]).default("auto"),
    crystal_approach: z.enum(["staircase", "pillar"]).default("pillar"),
    bed: z.strictObject(dragonBedShape).optional().describe("Manual protected bed setup using observed cells. Omit to let the one_cycle strategy build its own.") })
    .refine(value => !(value.strategy === "one_cycle" && value.bed), "Omit bed for an automatic one-cycle; use bed.one_cycle for a manual station.")
    .refine(value => !(value.strategy === "conventional" && value.bed?.one_cycle), "Omit strategy for a manual bed one-cycle."),
]);

export const runObjectiveInputSchema = z.strictObject({ objective: objectiveSchema });
export type Objective = z.output<typeof objectiveSchema>;

const stepEvidence = z.strictObject({
  step: z.number().int().positive(), name: z.string(), action: z.string(),
  status: z.enum(["succeeded", "partial", "failed", "cancelled", "unknown"]),
  reason: z.string().nullable(), evidence: factsSchema,
});
export const objectiveCheckpointSchema = z.strictObject({
  phase: z.enum(["working", "completed", "blocked", "cancelled"]), kind: z.string(),
  step: z.number().int().nonnegative(), completed: z.number().int().nonnegative(),
  childAction: z.string().nullable(), label: z.string().nullable(),
  childCheckpoint: factsSchema,
  steps: z.array(stepEvidence),
});
export const objectiveResultSchema = actionResultSchema({
  objective: z.strictObject({
    kind: z.string(), steps: z.array(stepEvidence), position: position.nullable(), blocked: z.string().nullable(),
    verified: factsSchema,
  }),
});
export type ObjectiveResult = z.output<typeof objectiveResultSchema>;
export type StepEvidence = z.output<typeof stepEvidence>;
