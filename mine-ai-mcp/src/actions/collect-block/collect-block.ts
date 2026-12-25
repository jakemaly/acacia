import { collectCheckpointSchema } from "../checkpoint-schemas.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { getAmbientHighlighterContext, type HighlightFrame } from "@aibengineering/minecraft-block-highlighter";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { DEFAULT_SCAFFOLD_BLOCKS } from "../../navigation/policy.js";
import { LOADED_SEARCH_RADIUS } from "../../navigation/processes/mining/block-exploration.js";
import {
  mine,
  type MinecraftBlock,
  type MineResult,
  type MineTarget,
} from "../../navigation/processes/mining/mine-process.js";
import { evaluateMineTarget, type MineTargetDecision } from "../../navigation/processes/mining/target-safety.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { ObserveRequest } from "../../session/request.js";
import { asVec3 } from "../../utils/index.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/watchers/discarded-items.js";
import { useItemAt } from "../../world/procedures/item-use.js";
import { observeToolTierLoss } from "../../world/watchers/tool-loss.js";
import { carriedSolidBlocks, placeSolidBlockInto } from "../../world/procedures/placement.js";
import { defineAction, type ActionContext } from "../action.js";
import { blockMatchesSelector, expectedDropName, inventoryCounts, inventoryGains, matureNetherWartStates, possibleCollectionProduct } from "./collection-facts.js";
import { createCollectionMovements } from "./collection-movements.js";
import {
  cellLabel,
  decimal,
  HIGHLIGHT_COLOURS,
  breakBudget,
  outcomes,
  parseCollectBlockRequest,
  COLLECT_BLOCK,
  COLLECT_BLOCK_DESCRIPTION,
  collectBlockInputSchema,
  collectBlockResultSchema,
  type BrokenCell,
  type CollectBlockRequest,
  type CollectBlockResult,
} from "./contract.js";
import { droppedItemName } from "../../world/dropped-items.js";

const sumValues = (record: Record<string, number>): number => Object.values(record).reduce((total, n) => total + n, 0);


interface CollectionTarget {
  readonly itemNames: ReadonlySet<string>;
  readonly blockStateIds: ReadonlySet<number>;
}

function collectionTarget(bot: Bot, request: CollectBlockRequest): CollectionTarget {
  const matching = Object.keys(bot.registry?.blocksByName ?? {}).filter((name) =>
    blockMatchesSelector(name, request.selector),
  );
  const names = matching.length > 0 ? matching : [request.selector];
  const itemNames = request.itemName === undefined
    ? new Set(names.flatMap((name) => [name, expectedDropName(bot, name)]))
    : new Set([request.itemName]);
  const blockStateIds = new Set<number>();
  const matureWart = matureNetherWartStates(bot);
  for (const name of matching) {
    const block = bot.registry.blocksByName[name]!;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) {
      if (name !== "nether_wart" || matureWart.has(stateId)) blockStateIds.add(stateId);
    }
  }
  return { itemNames, blockStateIds };
}

export function isBridgeDeck(bot: Pick<Bot, "blockAt">, block: Pick<MinecraftBlock, "name" | "position">): boolean {
  if (!DEFAULT_SCAFFOLD_BLOCKS.includes(block.name)) return false;
  const open = (dy: number) => {
    const neighbour = bot.blockAt(block.position.offset(0, dy, 0));
    return neighbour?.boundingBox === "empty";
  };
  return open(1) && open(-1);
}

function collectionMovements(bot: Bot, request: CollectBlockRequest, target: CollectionTarget) {
  return createCollectionMovements(bot, {
    protectedBlockNames: [],
    protectedScaffoldNames: [...target.itemNames],
    matchingStateIds: target.blockStateIds,
    exactTarget: request.exactTarget,
    scaffolding: request.scaffolding,
  });
}

export function inventoryStop(
  bot: Bot,
  request: CollectBlockRequest,
  itemNames: ReadonlySet<string>,
): string | null {
  if (request.allowFullInventory) return null;
  if (hasInventorySpaceFor(bot.inventory, itemNames)) return null;
  const totalSlots = bot.inventory.inventoryEnd - bot.inventory.inventoryStart;
  return outcomes.inventoryFull(totalSlots, [...itemNames]);
}

export function pursuedInventoryStop(
  bot: Bot,
  request: CollectBlockRequest,
  collectable: ReadonlySet<string>,
  pursued: readonly MineTarget[],
): string | null {
  const dropped = new Set<string>();
  for (const target of pursued) {
    if (target.kind !== "drop") continue;
    const entity = bot.entities[target.entityId];
    const name = entity === undefined ? null : droppedItemName(entity);
    if (name !== null && collectable.has(name)) dropped.add(name);
  }
  return inventoryStop(bot, request, dropped.size > 0 ? dropped : collectable);
}

function exactTargetStop(
  bot: Bot,
  request: CollectBlockRequest,
  canMine: (block: MinecraftBlock) => MineTargetDecision,
): string | null {
  if (!request.exactTarget) return null;
  const target = asVec3(request.exactTarget).floored();
  const block = bot.blockAt(target);
  if (!block || !blockMatchesSelector(block.name, request.selector)) {
    return outcomes.targetMismatch(request.exactTarget, block?.name ?? "unloaded", request.selector);
  }
  const decision = canMine(block);
  return decision.kind === "mineable" ? null : outcomes.unmineable(block.name, block.position, decision.reason);
}


export async function collectBlock(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CollectBlockRequest,
  context: ActionContext,
  discarded: DiscardedItems = createDiscardedItems(),
): Promise<CollectBlockResult> {
  const lifetime = new AbortController();
  try { return await beginCollectBlock(bot, navigation, request, discarded, () => {}, lifetime.signal)(context); }
  finally { lifetime.abort("Collection request settled."); }
}

function beginCollectBlock(
  bot: Bot,
  navigation: NavigationRuntime,
  request: CollectBlockRequest,
  discarded: DiscardedItems,
  observe: ObserveRequest = () => {},
  lifetime?: AbortSignal,
) {
  const inventoryBefore = inventoryCounts(bot);
  const start = bot.entity.position.clone();
  const target = collectionTarget(bot, request);
  const collectable = target.itemNames;
  const broken: MineResult["broken"][number][] = [];
  const toolLoss = observeToolTierLoss(bot);
  lifetime?.addEventListener("abort", () => toolLoss.close(), { once: true });
  observe(() => ({
    baseline: { ...inventoryBefore },
    checkpoint: {
      broken: broken.length,
      gained: sumValues(inventoryGains(bot, inventoryBefore, collectable)),
      requested: request.requested,
    },
    completion: {
      kind: "current",
      observed: sumValues(inventoryGains(bot, inventoryBefore, collectable)) >= request.requested,
      owes: `Net inventory gain of ${request.requested} collectible items still carried at settlement.`,
    },
  }));
  return async (context: ActionContext): Promise<CollectBlockResult> => {
    context.signal?.throwIfAborted();
    if (request.itemName !== undefined && !possibleCollectionProduct(bot, request.selector, request.itemName)) {
      return settle(bot, request, inventoryBefore, collectable, start, {
        status: "stopped", broken, reason: outcomes.invalidProduct(request.itemName, request.selector),
      });
    }
    const gained = () => sumValues(inventoryGains(bot, inventoryBefore, collectable));
    if (gained() >= request.requested) {
      return settle(bot, request, inventoryBefore, collectable, start, { status: "satisfied", broken, reason: null });
    }
    const movements = collectionMovements(bot, request, target);
    const buildingBlocks = () => carriedSolidBlocks(bot).filter((item) => !collectable.has(item.name));
    const canMine = (block: MinecraftBlock): MineTargetDecision => {
      if (!request.exactTarget && isBridgeDeck(bot, block)) return { kind: "prohibited", reason: outcomes.bridgeDeck };
      const decision = evaluateMineTarget(
        bot,
        movements,
        block,
        navigation.world,
        buildingBlocks().reduce((count, item) => count + item.count, 0),
      );
      return decision.kind === "mineable" && block.name === "nether_wart"
        ? { ...decision, routeMayBreak: false }
        : decision;
    };
    const stop = inventoryStop(bot, request, collectable) ?? exactTargetStop(bot, request, canMine);
    if (stop) {
      return settle(bot, request, inventoryBefore, collectable, start, { status: "stopped", broken, reason: stop });
    }

    const exactCell = request.exactTarget ? asVec3(request.exactTarget).floored() : null;

    const capacity = new AbortController();
    let capacityReason: string | null = null;
    let pursued: readonly MineTarget[] = [];
    const checkCapacity = () => {
      if (gained() >= request.requested || capacity.signal.aborted) return;
      capacityReason = pursuedInventoryStop(bot, request, collectable, pursued);
      if (capacityReason !== null) capacity.abort(new Error(capacityReason));
    };
    bot.on("physicsTick", checkCapacity);
    const highlights = new AbortController();
    const highlighter = getAmbientHighlighterContext()?.highlighter;
    let shown: readonly MineTarget[] | undefined;
    let frame: HighlightFrame = { label: "", blocks: [], entities: [] };
    highlighter?.followHighlights(() => {
      if (shown !== pursued) {
        shown = pursued;
        frame = targetHighlights(pursued);
      }
      return frame;
    }, highlights.signal);
    try {
      const result = await mine(bot, {
        ignoredDropIds: discarded.ignored(),
        route: (options) => navigation.navigate({ ...options, onToolSelected: toolLoss.select }),
        breakInPlace: (options) => navigation.breakBlockInPlace({ ...options, onToolSelected: toolLoss.select }),
        placeInto: (placementBot, cell, options) =>
          placeSolidBlockInto(placementBot, cell, buildingBlocks()[0] ?? null, options),
        cast: blockMatchesSelector("obsidian", request.selector) ? useItemAt : null,
        matches: (block: MinecraftBlock) => blockMatchesSelector(block.name, request.selector) &&
          (block.name !== "nether_wart" || target.blockStateIds.has(block.stateId)),
        canMine,
        matchingStateIds: target.blockStateIds,
        ...(exactCell !== null && { exactTarget: exactCell }),
        collects: (itemName) => collectable.has(itemName),
        isSatisfied: () => gained() >= request.requested,
        observedInventoryGain: gained,
        requested: request.requested,
        movements,
        castSearchRadius: LOADED_SEARCH_RADIUS,
        explore: exactCell === null,
        maximumBreaks: Math.max(0, breakBudget(request.requested, request.itemName) - broken.length),
        signal: AbortSignal.any([...(context.signal ? [context.signal] : []), capacity.signal]),
        ...(request.onToolLoss === "stop" && { stopSignal: toolLoss.signal }),
        onTargets: (targets) => {
          pursued = targets;
        },
        onBroken: (position) => broken.push(position),
      });

      return settle(
        bot, request, inventoryBefore, collectable, start,
        capacityReason === null ? { ...result, broken } : { status: "stopped", broken, reason: capacityReason },
      );
    } catch (error) {
      context.signal?.throwIfAborted();
      if (capacityReason === null || error !== capacity.signal.reason) throw error;
      return settle(bot, request, inventoryBefore, collectable, start, { status: "stopped", broken, reason: capacityReason });
    } finally {
      highlights.abort();
      bot.off("physicsTick", checkCapacity);
    }
  };
}

function targetHighlights(targets: readonly MineTarget[]): HighlightFrame {
  const frame: HighlightFrame = { label: "", blocks: [], entities: [] };
  for (const target of targets) {
    if (target.kind === "drop") {
      frame.entities.push({ entityId: target.entityId, colour: HIGHLIGHT_COLOURS.accepted });
    } else if (target.kind !== "anticipated_drop" && target.kind !== "settling_drop") {
      frame.blocks.push({ ...target.position, colour: HIGHLIGHT_COLOURS.candidate });
    }
  }
  if (frame.entities.length > 0) frame.label = `Collecting: ${frame.entities.length} dropped item targets`;
  else if (frame.blocks.length > 0) frame.label = `Mining: ${frame.blocks.length} work targets`;
  return frame;
}


function stopReason(request: CollectBlockRequest, result: MineResult, gained: number): string | null {
  switch (result.status) {
    case "satisfied":
      return null;
    case "no_targets":
      return outcomes.noLoadedTargets(request.selector);
    case "unreachable":
      return outcomes.targetsUnreachable(request.selector, result.reason ?? "no route was found");
    case "exhausted":
      return outcomes.dropAttemptsExhausted(result.broken.length, gained, request.requested);
    case "stopped":
      return result.reason ?? outcomes.incomplete;
  }
}

export function settle(
  bot: Bot,
  request: CollectBlockRequest,
  inventoryBefore: Record<string, number>,
  collectable: ReadonlySet<string>,
  start: Vec3,
  result: MineResult,
): CollectBlockResult {
  const gainedByItem = inventoryGains(bot, inventoryBefore, collectable);
  const gained = sumValues(gainedByItem);
  const bucketNames = ["bucket", "water_bucket", "lava_bucket"];
  const bucketsBefore = bucketNames.reduce((count, name) => count + (inventoryBefore[name] ?? 0), 0);
  const after = inventoryCounts(bot);
  const bucketsAfter = bucketNames.reduce((count, name) => count + (after[name] ?? 0), 0);
  const missingBucket = blockMatchesSelector("obsidian", request.selector) && bucketsAfter < bucketsBefore;
  const met = gained >= request.requested && result.status === "satisfied" && !missingBucket;
  const status = met ? "succeeded" : gained > 0 || result.broken.length > 0 ? "partial" : "failed";
  const brokenAt: BrokenCell[] = result.broken.map((cell) => ({
    x: cell.x,
    y: cell.y,
    z: cell.z,
    distanceFromStart: decimal(asVec3(cell).offset(0.5, 0.5, 0.5).distanceTo(start)),
  }));
  const collected = { requested: request.requested, gained, gainedByItem, blocksBroken: brokenAt.length, brokenAt };
  if (status === "succeeded") return { status, collected };
  return {
    status,
    error: outcomes.progress(
      missingBucket
        ? `[CASTING_BUCKET_MISSING] Carried buckets decreased from ${bucketsBefore} to ${bucketsAfter}; the missing bucket was not recovered.`
        : (stopReason(request, result, gained) ?? outcomes.incomplete),
      gained,
      request.requested,
      brokenAt.length,
    ),
    collected,
  };
}


export function formatCollectBlockResult(result: CollectBlockResult): string {
  const { collected } = result;
  const gains = Object.entries(collected.gainedByItem)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([item, count]) => `  - \`${item}\`: ${count}`)
    .join("\n");
  const brokenAt = collected.brokenAt
    .map((cell) => `  - ${cellLabel(cell)} (${cell.distanceFromStart} blocks from the start)`)
    .join("\n");
  const evidence = [
    `- Requested: ${collected.requested}`,
    `- Inventory gained: ${collected.gained}`,
    `- Matching blocks broken: ${collected.blocksBroken}`,
    ...(brokenAt ? [brokenAt] : []),
    "- Gains by item:",
    gains || "  - None observed",
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

export function createCollectBlockAction(
  bot: Bot,
  navigation: NavigationRuntime,
  discarded: DiscardedItems = createDiscardedItems(),
) {
  return defineAction({
    checkpointSchema: collectCheckpointSchema,
    name: COLLECT_BLOCK,
    description: COLLECT_BLOCK_DESCRIPTION,
    inputSchema: collectBlockInputSchema,
    resultSchema: collectBlockResultSchema,
    formatResult: formatCollectBlockResult,
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: {
      title: COLLECT_BLOCK,
      destructiveHint: true,
      openWorldHint: true,
    },
    parse: parseCollectBlockRequest,
    begin: (request, lifetime, observe) => beginCollectBlock(bot, navigation, request, discarded, observe, lifetime),
  });
}
