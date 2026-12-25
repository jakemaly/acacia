import { dropCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { Vec3 } from "vec3";
import type { BreakBlockInPlace } from "../../navigation/execution/in-place-break.js";
import {
  createMovements,
  customGoal,
  HORIZONTAL_TICKS_PER_BLOCK,
  type Navigate,
  type NavigationRuntime,
} from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/watchers/discarded-items.js";
import { carriedCount, settleInventoryCount } from "../../world/watchers/inventory-count.js";
import { placeSolidBlockInto } from "../../world/procedures/placement.js";
import { defineAction, type ActionContext } from "../action.js";
import { equipmentSlots } from "../equip/index.js";
import { describeNavigation } from "../navigation-result.js";
import {
  dropItemOutcomes,
  NEVER_DROPPED_SLOTS,
  parseDropItemRequest,
  DROP_ITEM,
  DROP_ITEM_DESCRIPTION,
  dropItemInputSchema,
  dropItemResultSchema,
  type DropItemEvidence,
  type DroppedItem,
  type DropItemRequest,
  type DropItemResult,
  type HoleClosure,
} from "./contract.js";
import {
  DisposalHoleError,
  observeHoleDrops,
  prepareDisposalHole,
  sealDisposalHole,
  snapshotDroppedCounts,
} from "./disposal-hole.js";
import { droppedItemName, snapshotEntityIds } from "../../world/dropped-items.js";

const TOSS_SETTLE_MS = 1_500;

const DISCARD_ATTRIBUTION_RADIUS = 4;

const HOLE_CLEARANCE = 3;

export interface DropItemDependencies {
  readonly navigate: Navigate;
  readonly breakInPlace: BreakBlockInPlace;
  readonly placeInto: typeof placeSolidBlockInto;
  readonly settleMs?: number;
}

function productionDependencies(navigation: NavigationRuntime): DropItemDependencies {
  return {
    navigate: navigation.navigate,
    breakInPlace: navigation.breakBlockInPlace,
    placeInto: placeSolidBlockInto,
  };
}

const stacksOf = (bot: Bot, itemName: string): Item[] => bot.inventory.items().filter((item) => item.name === itemName);

function wornSlot(bot: Bot, itemName: string): string | null {
  const slots = equipmentSlots(bot);
  const byName: Record<(typeof NEVER_DROPPED_SLOTS)[number], string | null> = {
    head: slots.head,
    torso: slots.torso,
    legs: slots.legs,
    feet: slots.feet,
    "off-hand": slots.offHand,
  };
  return NEVER_DROPPED_SLOTS.find((slot) => byName[slot] === itemName) ?? null;
}

async function tossItem(
  bot: Bot,
  itemName: string,
  requested: number | null,
  context: ActionContext,
  settleMs: number,
): Promise<DroppedItem> {
  const carriedBefore = carriedCount(bot, itemName);
  if (carriedBefore === 0) {
    return {
      item: itemName,
      requested,
      carriedBefore: 0,
      carriedAfter: 0,
      dropped: 0,
      error: dropItemOutcomes.notCarried(itemName),
    };
  }

  let remaining = requested ?? carriedBefore;
  try {
    for (const stack of stacksOf(bot, itemName)) {
      if (remaining <= 0) break;
      context.signal?.throwIfAborted();
      if (remaining >= stack.count) {
        await bot.tossStack(stack);
        remaining -= stack.count;
      } else {
        await bot.toss(stack.type, null, remaining);
        remaining = 0;
      }
    }
  } catch (cause) {
    context.signal?.throwIfAborted();
    const carriedAfter = carriedCount(bot, itemName);
    return {
      item: itemName,
      requested,
      carriedBefore,
      carriedAfter,
      dropped: carriedBefore - carriedAfter,
      error: dropItemOutcomes.rejected(itemName, cause),
    };
  }

  const expected = requested ?? carriedBefore;
  const settled = await settleInventoryCount(bot, itemName, Math.max(0, carriedBefore - expected), {
    timeoutMs: settleMs,
    signal: context.signal,
  });
  context.signal?.throwIfAborted();

  const carriedAfter = settled.count;
  const dropped = carriedBefore - carriedAfter;
  return dropped >= expected
    ? { item: itemName, requested, carriedBefore, carriedAfter, dropped }
    : {
        item: itemName,
        requested,
        carriedBefore,
        carriedAfter,
        dropped,
        error: dropItemOutcomes.notObserved(itemName, carriedAfter),
      };
}

function rememberDiscards(bot: Bot, baseline: ReadonlySet<number>, discarded: DiscardedItems): void {
  const ids = Object.values(bot.entities)
    .filter((entity) => !baseline.has(entity.id))
    .filter((entity) => entity.position.distanceTo(bot.entity.position) <= DISCARD_ATTRIBUTION_RADIUS)
    .filter((entity) => droppedItemName(entity) !== null || entity.name === "item")
    .map((entity) => entity.id);
  discarded.remember(ids);
}

async function stepAwayFromHole(
  bot: Bot,
  hole: Vec3,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<{ distance: number; error?: string }> {
  const column = { x: hole.x + 0.5, z: hole.z + 0.5 };
  const distanceFrom = (position: { x: number; z: number }) =>
    Math.hypot(position.x - column.x, position.z - column.z);
  const goal = customGoal(
    `clear-of-hole:${hole.x},${hole.y},${hole.z}`,
    (node) => distanceFrom({ x: node.feet.x + 0.5, z: node.feet.z + 0.5 }) >= HOLE_CLEARANCE,
    (node) =>
      Math.max(0, HOLE_CLEARANCE - distanceFrom({ x: node.feet.x + 0.5, z: node.feet.z + 0.5 })) *
      HORIZONTAL_TICKS_PER_BLOCK,
  );
  try {
    const route = await dependencies.navigate({
      movements: createMovements(bot),
      goal,
      signal: context.signal,
    });
    const distance = Number(distanceFrom(bot.entity.position).toFixed(2));
    return distance >= HOLE_CLEARANCE
      ? { distance }
      : { distance, error: `[DROP_HOLE_BESIDE] Still ${distance} blocks from the hole: ${describeNavigation(route)}` };
  } catch (cause) {
    context.signal?.throwIfAborted();
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      distance: Number(distanceFrom(bot.entity.position).toFixed(2)),
      error: `[DROP_HOLE_BESIDE] Could not step back from the hole: ${reason}`,
    };
  }
}

async function closeDisposalHole(
  bot: Bot,
  hole: Vec3,
  dependencies: DropItemDependencies,
  context: ActionContext,
  discarding: ReadonlySet<string>,
): Promise<HoleClosure> {
  const seal = await sealDisposalHole(bot, hole, dependencies.placeInto, context, discarding);
  const retreat = await stepAwayFromHole(bot, hole, dependencies, context);
  const errors = [seal.error, retreat.error].filter((error): error is string => error !== undefined);
  return {
    item: seal.item,
    placed: seal.placed,
    distance: retreat.distance,
    ...(errors.length > 0 && { error: errors.join(" ") }),
  };
}

export async function dropItem(
  bot: Bot,
  request: DropItemRequest,
  context: ActionContext,
  dependencies: DropItemDependencies,
  discarded: DiscardedItems,
): Promise<DropItemResult> {
  context.signal?.throwIfAborted();
  const freeSlotsBefore = bot.inventory.emptySlotCount();
  const progressItems = request.items.map((item) => ({ item: item.itemName, requested: item.count ?? carriedCount(bot, item.itemName), before: carriedCount(bot, item.itemName) }));
  context.observeProgress?.(() => ({ baseline: { freeSlots: freeSlotsBefore },
    checkpoint: { phase: "disposing", freeSlots: bot.inventory.emptySlotCount(), items: progressItems.map((item) => ({
      ...item, current: carriedCount(bot, item.item), removed: item.before - carriedCount(bot, item.item),
    })) },
    completion: { kind: "event", observed: false, owes: "Requested items removed and disposal outcome confirmed." },
  }));
  const entityBaseline = snapshotEntityIds(bot);
  const heldName = bot.heldItem?.name;

  let hole: Vec3 | null = null;
  if (request.destination.kind === "hole") {
    try {
      hole = await prepareDisposalHole(bot, createMovements(bot), dependencies.breakInPlace, context);
    } catch (cause) {
      context.signal?.throwIfAborted();
      if (!(cause instanceof DisposalHoleError)) throw cause;
      return {
        status: "failed",
        error: cause.message,
        drop: {
          dropped: [],
          freeSlotsBefore,
          freeSlotsAfter: bot.inventory.emptySlotCount(),
          droppedAt: { ...bot.entity.position },
          recipient: null,
          hole,
          holeClosure: null,
        },
      };
    }
  }

  const holeBaseline = hole ? snapshotDroppedCounts(bot) : new Map<number, number>();
  const dropped: DroppedItem[] = [];
  for (const { itemName, count } of request.items) {
    context.signal?.throwIfAborted();

    const worn = wornSlot(bot, itemName);
    if (worn) {
      dropped.push({
        item: itemName,
        requested: count,
        carriedBefore: carriedCount(bot, itemName),
        carriedAfter: carriedCount(bot, itemName),
        dropped: 0,
        error: dropItemOutcomes.worn(itemName, worn),
      });
      continue;
    }
    if (!request.allowEquipped && (request.destination.kind === "hole" ? heldName : bot.heldItem?.name) === itemName) {
      dropped.push({
        item: itemName,
        requested: count,
        carriedBefore: carriedCount(bot, itemName),
        carriedAfter: carriedCount(bot, itemName),
        dropped: 0,
        error: dropItemOutcomes.held(itemName),
      });
      continue;
    }

    dropped.push(await tossItem(bot, itemName, count, context, dependencies.settleMs ?? TOSS_SETTLE_MS));
  }

  if (dropped.some((entry) => entry.dropped > 0)) rememberDiscards(bot, entityBaseline, discarded);

  const freeSlotsAfter = bot.inventory.emptySlotCount();
  const droppedAt = { ...bot.entity.position };
  let landed = true;
  let holeClosure: HoleClosure | null = null;
  if (hole) {
    landed = await observeHoleDrops(bot, hole, holeBaseline, dropped, context, dependencies.settleMs ?? TOSS_SETTLE_MS);
    context.signal?.throwIfAborted();
    holeClosure = await closeDisposalHole(bot, hole, dependencies, context, new Set(request.items.map((item) => item.itemName)));
  }

  const evidence: DropItemEvidence = {
    dropped,
    freeSlotsBefore,
    freeSlotsAfter,
    droppedAt,
    recipient: null,
    hole,
    holeClosure,
  };

  if (!landed) {
    return {
      status: "failed",
      error:
        "[DROP_HOLE_CONTENTS_NOT_OBSERVED] The inventory changed, but not all tossed items were observed at the bottom of the hole.",
      drop: evidence,
    };
  }
  const failed = dropped.filter((entry) => entry.error).length;
  if (failed === 0) return { status: "succeeded", drop: evidence };
  return {
    status: failed === dropped.length ? "failed" : "partial",
    error: dropItemOutcomes.incomplete(failed, dropped.length),
    drop: evidence,
  };
}

export function formatDropItemResult(result: DropItemResult): string {
  const { drop } = result;
  const lines = drop.dropped.map((entry) =>
    entry.error
      ? `- Could not drop **${entry.item}**: ${entry.error}`
      : `- Dropped **${entry.item}** x${entry.dropped} (carried ${entry.carriedBefore} → ${entry.carriedAfter}).`,
  );

  const at = drop.droppedAt;
  lines.push(
    "",
    drop.recipient
      ? `Handed to **${drop.recipient.name}** from ${drop.recipient.distance} blocks away, at \`${at.x.toFixed(1)}, ${at.y.toFixed(1)}, ${at.z.toFixed(1)}\`.`
      : `Dropped at \`${at.x.toFixed(1)}, ${at.y.toFixed(1)}, ${at.z.toFixed(1)}\`.`,
    `Free slots ${drop.freeSlotsBefore} → ${drop.freeSlotsAfter}.`,
  );
  if (drop.hole) {
    lines.push(`Disposal hole bottom: \`${drop.hole.x}, ${drop.hole.y}, ${drop.hole.z}\` (two blocks deep).`);
    const closure = drop.holeClosure;
    if (closure) {
      if (closure.placed > 0) lines.push(`Placed ${closure.placed} ${closure.item} in the disposal shaft.`);
      lines.push(`Standing ${closure.distance} blocks from the disposal hole.`);
      if (closure.error) lines.push(closure.error);
    }
  } else if (drop.dropped.some((entry) => !entry.error)) {
    lines.push("Dropped items despawn after about five minutes and this bot may pick them up again if it stays close.");
  }
  if (result.status !== "succeeded") lines.push("", `**Observed stop:** ${result.error}`);
  return lines.join("\n");
}

export function createDropItemAction(
  bot: Bot,
  navigation: NavigationRuntime,
  discarded: DiscardedItems = createDiscardedItems(),
  dependencies: DropItemDependencies = productionDependencies(navigation),
) {
  return defineAction({
    checkpointSchema: dropCheckpointSchema,
    name: DROP_ITEM,
    description: DROP_ITEM_DESCRIPTION,
    inputSchema: dropItemInputSchema,
    resultSchema: dropItemResultSchema,
    formatResult: formatDropItemResult,
    execution: { kind: "task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    parse: parseDropItemRequest,
    execute: (request, context) => dropItem(bot, request, context, dependencies, discarded),
  });
}
