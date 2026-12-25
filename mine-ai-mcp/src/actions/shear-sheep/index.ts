import type { Bot } from "mineflayer";
import { z } from "zod";
import { createMovements, nearEntityGoal, type NavigationRuntime } from "../../navigation/index.js";
import { pickupObservedItem } from "../../navigation/processes/item-pickup.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { waitForSignal } from "../../utils/signals.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { DROPPED_ITEM_OBSERVATION_EVENTS, findNewItemEntity, snapshotEntityIds } from "../../world/dropped-items.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { observeMobAge } from "../../world/mob-age.js";
import { carriedCount } from "../../world/watchers/inventory-count.js";
import { actionResultSchema, defineAction } from "../action.js";

export const SHEAR_SHEEP = "shear_sheep";
export const SHEAR_SHEEP_DESCRIPTION =
  "Collect new wool of one color using carried shears on nearby, already-loaded adult sheep. Approaches safely, shears each target at most once per request, and verifies wool in inventory. Specify an exact sheep entity ID or use the observed herd.";

const woolColors = ["white_wool", "orange_wool", "magenta_wool", "light_blue_wool", "yellow_wool", "lime_wool",
  "pink_wool", "gray_wool", "light_gray_wool", "cyan_wool", "purple_wool", "blue_wool", "brown_wool",
  "green_wool", "red_wool", "black_wool"] as const;

export const shearSheepInputSchema = z.strictObject({
  wool: z.enum(woolColors).default("white_wool").describe("Wool color to collect. Only matching sheep are approached."),
  count: z.number().int().min(1).max(36).default(6).describe("Target number of new wool items to carry."),
  entity_id: z.number().int().positive().optional().describe("Optional exact loaded sheep ID to shear instead of selecting from the herd."),
});

const checkpointSchema = z.strictObject({ targetId: z.number().int().nullable(), sheared: z.number().int(),
  gained: z.number().int(), requested: z.number().int() });
const resultSchema = actionResultSchema({ shearing: checkpointSchema.extend({ wool: z.enum(woolColors) }) });

type Sheep = Bot["entity"];

function woolFlags(bot: Bot, sheep: Sheep | undefined): number | null {
  if (!sheep?.isValid || sheep.name !== "sheep" || observeMobAge(bot, sheep) !== "adult") return null;
  const index = bot.registry.entitiesByName.sheep?.metadataKeys?.indexOf("wool") ?? -1;
  if (index < 0) return null;
  const value: unknown = sheep.metadata[index] ?? 0;
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function reachable(bot: Bot, sheep: Sheep): boolean {
  const eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0);
  const direction = sheep.position.offset(0, sheep.height / 2, 0).minus(eye);
  const range = direction.norm();
  return range <= 2.8 && !bot.world.raycast(eye, direction.normalize(), range);
}

export function createShearSheepAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    name: SHEAR_SHEEP,
    description: SHEAR_SHEEP_DESCRIPTION,
    inputSchema: shearSheepInputSchema,
    resultSchema,
    checkpointSchema,
    parse: input => shearSheepInputSchema.parse(input),
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    begin: (request, lifetime, observe) => {
      const inventory = () => carriedCount(bot, request.wool);
      const initial = inventory();
      const dimension = bot.game.dimension;
      const color = woolColors.indexOf(request.wool);
      const eligible = (entity: Sheep) => woolFlags(bot, entity) === color;
      const candidates = Object.values(bot.entities)
        .filter(entity => (request.entity_id === undefined || entity.id === request.entity_id) && eligible(entity))
        .map(entity => ({ id: entity.id, distance: entity.position.distanceTo(bot.entity.position) }))
        .filter(({ distance }) => distance <= 24)
        .sort((a, b) => a.distance - b.distance).slice(0, 12);
      const movements = createMovements(bot, { allowDigging: false, scaffolding: false });
      const space = () => hasInventorySpaceFor(bot.inventory, new Set([request.wool]));
      let sheared = 0;
      let collected = 0;
      let pending: { id: number; start: number; source: Sheep["position"]; seen: Set<number>; confirmed: boolean } | undefined;
      const checkpoint = () => ({ targetId: pending?.id ?? candidates[0]?.id ?? null, sheared,
        gained: Math.max(0, Math.min(collected, inventory() - initial)), requested: request.count });
      const result = (error: string): z.output<typeof resultSchema> => {
        const shearing = { ...checkpoint(), wool: request.wool };
        return shearing.gained >= request.count ? { status: "succeeded", shearing }
          : { status: sheared > 0 ? "partial" : "failed", error, shearing };
      };
      observe(() => ({ baseline: { inventory: initial }, checkpoint: checkpoint(), completion: {
        kind: "current", observed: checkpoint().gained >= request.count, owes: "Observe newly collected wool from sheared sheep in inventory.",
      } }));

      return async (context) => {
        const signal = context.signal ?? lifetime;
        let reason = "No matching unsheared adult sheep remained in the observed herd.";
        while (pending || candidates.length) {
          signal.throwIfAborted();
          if (bot.game.dimension !== dimension) return result("Dimension changed during sheep shearing.");
          if (!pending) {
            const { id } = candidates[0]!;
            const target = () => bot.entities[id];
            if (!space()) return result(`No inventory space for ${request.wool}.`);
            const shears = bot.inventory.items().find(item => item.name === "shears");
            if (!shears) return result("No shears are carried. Craft shears from two iron ingots.");
            let sheep = target();
            if (sheep && eligible(sheep) && !reachable(bot, sheep)) {
              await navigation.navigate({ goal: nearEntityGoal({ id }, 2), movements, signal, timeoutMs: 4_000 });
            }
            signal.throwIfAborted();
            sheep = target();
            if (!sheep || !eligible(sheep) || !reachable(bot, sheep)) {
              reason = `Sheep #${id} is no longer unsheared, visible and in reach.`;
              candidates.shift();
              continue;
            }
            await bot.equip(shears, "hand");
            signal.throwIfAborted();
            await bot.lookAt(sheep.position.offset(0, 1, 0), true);
            signal.throwIfAborted();
            if (target() !== sheep || !eligible(sheep) || !reachable(bot, sheep) || bot.heldItem?.name !== "shears") {
              reason = `Could not verify shears in hand and sheep #${id} in reach.`;
              candidates.shift();
              continue;
            }
            pending = { id, start: inventory(), source: sheep.position.clone(), seen: new Set(snapshotEntityIds(bot)), confirmed: false };
            candidates.shift();
            await bot.activateEntity(sheep);
          }
          const attempt = pending;
          if (!attempt.confirmed) {
            const expected = color | 0x10;
            const observed = await waitForSignal(() => woolFlags(bot, bot.entities[attempt.id]) === expected || null,
              bot, ["entityUpdate", "entityGone"], { timeoutMs: 1_200, context: { signal } });
            signal.throwIfAborted();
            if (!observed) return result(`Server shearing of sheep #${attempt.id} was not confirmed.`);
            attempt.confirmed = true;
            sheared++;
          }
          const findDrop = () => findNewItemEntity(bot, { baseline: attempt.seen, source: attempt.source,
            itemName: request.wool, maxDistance: 4 });
          for (let pickup = 0; pickup < 3 && collected + inventory() - attempt.start < request.count; pickup++) {
            const drop = findDrop() ?? (inventory() === attempt.start ? await waitForSignal(findDrop,
              bot, [...DROPPED_ITEM_OBSERVATION_EVENTS], { timeoutMs: 900, context: { signal } }) : null);
            signal.throwIfAborted();
            if (!drop) break;
            const before = inventory();
            const outcome = await pickupObservedItem(bot, { entityId: drop.id, navigate: navigation.navigate, movements,
              hasArrived: () => inventory() > before, signal, timeoutMs: 3_000 });
            attempt.seen.add(drop.id);
            if (outcome.kind === "inventory_full") { reason = outcome.reason; break; }
          }
          const gain = Math.max(0, Math.min(3, inventory() - attempt.start));
          collected += gain;
          pending = undefined;
          if (checkpoint().gained >= request.count) break;
          if (gain === 0) return result(`Sheep #${attempt.id} was sheared, but no wool reached inventory. Look for its nearby dropped wool.`);
        }
        return result(reason);
      };
    },
    formatResult: ({ shearing, ...outcome }) =>
      `Collected ${shearing.gained}/${shearing.requested} ${shearing.wool} from ${shearing.sheared} sheared sheep.${"error" in outcome ? `\n${outcome.error}` : ""}`,
  });
}
