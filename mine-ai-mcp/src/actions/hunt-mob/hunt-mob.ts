import { huntCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createMovements, type NavigationResult, type NavigationRuntime } from "../../navigation/index.js";
import {
  hunt,
  type EngagementOutcome,
  type HuntRequest,
  type HuntResult,
} from "../../navigation/processes/hunting/hunt-process.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { ObserveRequest } from "../../session/request.js";
import {
  HOSTILE_CONTACT_RANGE,
  type CombatController,
  type CombatOutcome,
  type CombatStyle,
} from "../../survival/index.js";
import { Budgets } from "../../survival/state/budgets.js";
import { waitForSignal, type Position3 } from "../../utils/index.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/watchers/discarded-items.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import {
  pickupObservedItem,
} from "../../navigation/processes/item-pickup.js";
import { defineAction, type ActionContext } from "../action.js";
import {
  huntMobOutcomes,
  parseHuntMobRequest,
  COLLECT_MOB_DROP,
  COLLECT_MOB_DROP_DESCRIPTION,
  huntMobInputSchema,
  huntMobResultSchema,
  type HuntEvidence,
  type HuntTargetSighting,
  type HuntTermination,
  type HuntMobRequest,
  type HuntMobResult,
} from "./contract.js";
import { observeHuntDrops } from "./drop-accounting.js";
import { quarryDownAtLavaShore } from "../../survival/weapons/melee.js";
import { collectionTargetSafetyTier, compareCollectionTargets } from "./target-selection.js";
import { closestLoadedSpawner, SpawnerCamp, spawnerCampGoal } from "./spawner-camp.js";
import { DROPPED_ITEM_OBSERVATION_EVENTS, findNewItemEntity, snapshotEntityIds, type ObservedItemEntity } from "../../world/dropped-items.js";

type Entity = Parameters<Bot["attack"]>[0];

const HUNT_DROP_OBSERVATION_MS = 1_000;
const HUNT_SWEEP_RADIUS = 4;
export const SPAWNER_ADMISSION_RADIUS = 16;
const HUNT_SWEEP_LIMIT = 4;

export interface TargetEngagement {
  readonly outcome: CombatOutcome;
  readonly deathPosition: Position3 | null;
}

export interface HuntDrop {
  readonly name: string;
  readonly id: number;
}

export type HuntPursuit = Omit<HuntRequest, "route" | "movements" | "preflight"> & {
  readonly ground?: Position3;
};

export interface HuntMobDependencies {
  readonly createCamp: (waitMs: number, position?: Vec3) => SpawnerCamp;
  readonly finish: (signal: AbortSignal) => ReturnType<CombatController["finish"]>;
  readonly pursue: (pursuit: HuntPursuit) => Promise<HuntResult>;
  readonly engageTarget: (target: Entity, context: ActionContext, ground?: Position3) => Promise<TargetEngagement>;
  readonly collectDropAfterDeath: (
    observation: HuntDropObservation,
    context: ActionContext,
  ) => Promise<HuntDropCollection>;
  readonly sweepDropsAfterDeath: (observation: HuntSweepObservation, context: ActionContext) => Promise<number>;
  readonly gatherLoadedDrops: (drop: HuntDrop, context: ActionContext, anchor?: Position3) => Promise<number>;
}

export function huntMobDependencies(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  discarded: DiscardedItems = createDiscardedItems(),
): HuntMobDependencies {
  return {
    createCamp: (waitMs, position) =>
      new SpawnerCamp(bot, position ?? closestLoadedSpawner(bot), waitMs, async (position, signal) => {
        const admitted = combat.policy.combat.terrain;
        const changed = new AbortController();
        let pending: Promise<NavigationResult> | null = null;
        const remove = combat.policy.onChange(async ({ effective: { combat: effective } }) => {
          if (effective.terrain.dig === admitted.dig && effective.terrain.place === admitted.place) return;
          changed.abort("Spawner return terrain permissions changed.");
          await pending?.catch(() => {});
        });
        try {
          pending = navigation.navigate({
            goal: spawnerCampGoal(position),
            movements: createMovements(bot, { allowDigging: admitted.dig, scaffolding: admitted.place }),
            signal,
            stopSignal: changed.signal,
          });
          return await pending;
        } finally {
          remove();
        }
      }),
    finish: (signal) => combat.finish(signal),
    pursue: async (pursuit) => {
      const admitted = combat.policy.combat;
      if (!admitted.melee && !admitted.bow)
        return {
          status: "capability_blocked",
          reason: "[COMBAT_CONSTRAINED] No attack method is permitted for the requested quarry.",
        };
      const stop = new AbortController();
      let pending: Promise<HuntResult> | null = null;
      const remove = combat.policy.onChange(async ({ effective: { combat: effective } }) => {
        if (
          effective.terrain.dig === admitted.terrain.dig &&
          effective.terrain.place === admitted.terrain.place &&
          (effective.melee || effective.bow)
        )
          return;
        stop.abort("Combat approach permissions changed.");
        await pending?.catch(() => {});
      });
      try {
        pending = hunt(bot, {
          ...pursuit,
          matches: (entity) =>
            pursuit.matches(entity) &&
            !quarryDownAtLavaShore(navigation.world, pursuit.ground ?? bot.entity.position, entity.position),
          signal: AbortSignal.any([stop.signal, ...(pursuit.signal ? [pursuit.signal] : [])]),
          movements: createMovements(bot, {
            allowSprinting: true,
            allowDigging: admitted.terrain.dig,
            scaffolding: admitted.terrain.place,
          }),
          route: navigation.navigate,
          preflight: (target) => combat.resourceRefusal(target, admitted),
        });
        return await pending;
      } finally {
        remove();
      }
    },
    engageTarget: (target, context, ground) => engageTarget(bot, combat, target, context, ground),
    collectDropAfterDeath: (observation, context) =>
      collectDropAfterDeath(bot, navigation, observation, context, discarded),
    sweepDropsAfterDeath: (observation, context) =>
      sweepDropsAfterDeath(bot, navigation, observation, context, discarded),
    gatherLoadedDrops: (drop, context, anchor) => gatherLoadedDrops(bot, navigation, drop, context, discarded, anchor),
  };
}

function positionOf(entity: Entity): Position3 {
  return { x: entity.position.x, y: entity.position.y, z: entity.position.z };
}

export async function engageTarget(
  bot: Bot,
  combat: CombatController,
  target: Entity,
  context: ActionContext,
  ground?: Position3,
): Promise<TargetEngagement> {
  let deathPosition: Position3 | null = null;
  const onDeath = (entity: Entity) => {
    if (entity.id === target.id) deathPosition = positionOf(entity);
  };
  bot.on("entityDead", onDeath);
  try {
    const signal = context.signal ?? new AbortController().signal;
    const targetId = target.id;
    const outcome = await combat.engage(targetId, signal, "pursue", ground ? { ground } : {});
    return { outcome, deathPosition: outcome.kind === "died" ? (deathPosition ?? positionOf(target)) : null };
  } finally {
    bot.removeListener("entityDead", onDeath);
  }
}

export type HuntDropCollection =
  | { readonly kind: "collected" }
  | { readonly kind: "inventory_full"; readonly reason: string }
  | { readonly kind: "not_observed" }
  | { readonly kind: "item_gone" }
  | { readonly kind: "not_collected"; readonly route: NavigationResult };

export interface HuntSweepObservation {
  readonly entityBaseline: ReadonlySet<number>;
  readonly deathPosition: Position3;
}

export interface HuntDropObservation extends HuntSweepObservation {
  readonly anchor?: Position3;
  readonly dropName: string;
  readonly dropId: number;
  readonly inventoryBefore: number;
}

export async function collectDropAfterDeath(
  bot: Bot,
  navigation: NavigationRuntime,
  observation: HuntDropObservation,
  context: ActionContext,
  discarded: DiscardedItems,
): Promise<HuntDropCollection> {
  const hasArrived = () => bot.inventory.count(observation.dropId, null) > observation.inventoryBefore;
  const sighting = await waitForSignal(
    () => {
      if (hasArrived()) return { kind: "collected" as const };
      const entity = findNewItemEntity(bot, {
        baseline: observation.entityBaseline,
        itemName: observation.dropName,
        source: observation.anchor ?? observation.deathPosition,
        maxDistance: observation.anchor ? SPAWNER_ADMISSION_RADIUS : Number.POSITIVE_INFINITY,
        ignoreIds: discarded.ignored(),
      });
      return entity ? { kind: "entity" as const, entity } : null;
    },
    [bot, bot.inventory],
    [...DROPPED_ITEM_OBSERVATION_EVENTS, "updateSlot"],
    { timeoutMs: HUNT_DROP_OBSERVATION_MS, context },
  );
  if (!sighting) return { kind: "not_observed" };
  if (sighting.kind === "collected") return sighting;

  return pickupObservedItem(bot, {
    entityId: sighting.entity.id,
    movements: createMovements(bot),
    navigate: navigation.navigate,
    hasArrived,
    signal: context.signal,
  });
}

function carriedItemCount(bot: Bot): number {
  return bot.inventory.items().reduce((total, item) => total + item.count, 0);
}

export async function sweepDropsAfterDeath(
  bot: Bot,
  navigation: NavigationRuntime,
  observation: HuntSweepObservation,
  context: ActionContext,
  discarded: DiscardedItems,
): Promise<number> {
  const attempted = new Set(observation.entityBaseline);
  const nextItem = (): ObservedItemEntity | null =>
    findNewItemEntity(bot, {
      baseline: attempted,
      source: observation.deathPosition,
      maxDistance: HUNT_SWEEP_RADIUS,
      ignoreIds: discarded.ignored(),
    });
  let collected = 0;
  let item = await waitForSignal(nextItem, [bot], [...DROPPED_ITEM_OBSERVATION_EVENTS], {
    timeoutMs: HUNT_DROP_OBSERVATION_MS,
    context,
  });
  while (item && collected < HUNT_SWEEP_LIMIT) {
    context.signal?.throwIfAborted();
    attempted.add(item.id);
    const before = carriedItemCount(bot);
    const pickup = await pickupObservedItem(bot, {
      entityId: item.id,
      movements: createMovements(bot),
      navigate: navigation.navigate,
      hasArrived: () => carriedItemCount(bot) > before,
      signal: context.signal,
    });
    if (pickup.kind === "collected") collected += 1;
    if (pickup.kind === "not_collected" || pickup.kind === "inventory_full") break;
    item = nextItem();
  }
  return collected;
}

export async function gatherLoadedDrops(
  bot: Bot,
  navigation: NavigationRuntime,
  drop: HuntDrop,
  context: ActionContext,
  discarded: DiscardedItems,
  anchor?: Position3,
): Promise<number> {
  const attempted = new Set<number>();
  let collected = 0;
  while (collected < HUNT_SWEEP_LIMIT) {
    context.signal?.throwIfAborted();
    const item = findNewItemEntity(bot, {
      baseline: attempted,
      itemName: drop.name,
      source: anchor ?? bot.entity.position,
      maxDistance: anchor ? SPAWNER_ADMISSION_RADIUS : Number.POSITIVE_INFINITY,
      ignoreIds: discarded.ignored(),
    });
    if (!item) return collected;
    attempted.add(item.id);
    const before = bot.inventory.count(drop.id, null);
    const pickup = await pickupObservedItem(bot, {
      entityId: item.id,
      movements: createMovements(bot),
      navigate: navigation.navigate,
      hasArrived: () => bot.inventory.count(drop.id, null) > before,
      signal: context.signal,
    });
    if (pickup.kind === "collected") collected += 1;
    if (pickup.kind === "not_collected" || pickup.kind === "inventory_full") return collected;
  }
  return collected;
}

interface HuntObservation {
  stopReason: HuntTermination;
  readonly drops: ReturnType<typeof observeHuntDrops>;
  readonly mob: string;
  readonly drop: string;
  readonly requested: number;
  readonly inventoryBefore: number;
  inventoryAfter: number;
  targetsEngaged: number;
  selectedTargetId: number | null;
  readonly targetChanges: HuntEvidence["targetChanges"];
  targetDeathsObserved: number;
  attacks: number;
  readonly combatStyles: Set<CombatStyle>;
  projectileGuards: number;
  otherDropsCollected: number;
  readonly loadedTargets: () => HuntTargetSighting[];
}

function huntEvidence(observation: HuntObservation): HuntEvidence {
  return {
    mob: observation.mob,
    drop: observation.drop,
    requested: observation.requested,
    inventoryBefore: observation.inventoryBefore,
    inventoryAfter: observation.inventoryAfter,
    gained: Math.max(0, observation.inventoryAfter - observation.inventoryBefore),
    targetsEngaged: observation.targetsEngaged,
    retargets: observation.targetChanges.length,
    targetChanges: [...observation.targetChanges],
    targetDeathsObserved: observation.targetDeathsObserved,
    attacks: observation.attacks,
    combatStyles: [...observation.combatStyles],
    projectileGuards: observation.projectileGuards,
    otherDropsCollected: observation.otherDropsCollected,
    targets: observation.loadedTargets(),
    drops: observation.drops().filter((drop) => drop.state === "loaded"),
  };
}

function loadedTargets(bot: Bot, species: string, entityType: number | undefined): HuntTargetSighting[] {
  const origin = bot.entity?.position;
  if (!origin || entityType === undefined) return [];
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.id !== bot.entity.id && entity.isValid && entity.entityType === entityType)
    .map((entity) => ({
      species,
      id: entity.id,
      x: Math.floor(entity.position.x),
      y: Math.floor(entity.position.y),
      z: Math.floor(entity.position.z),
      distance: Number(entity.position.distanceTo(origin).toFixed(1)),
    }))
    .sort((left, right) => left.distance - right.distance);
}

type HuntAttemptResult =
  | { readonly status: "succeeded"; readonly hunt: HuntEvidence; readonly termination: HuntTermination }
  | {
      readonly status: "partial" | "failed";
      readonly error: string;
      readonly hunt: HuntEvidence;
      readonly termination: HuntTermination;
    };

function stoppedResult(
  error: string,
  observation: HuntObservation,
  termination: HuntTermination = observation.stopReason,
): HuntAttemptResult {
  const hunt = huntEvidence(observation);
  const madePhysicalProgress = hunt.gained > 0 || hunt.targetDeathsObserved > 0 || hunt.attacks > 0;
  return { status: madePhysicalProgress ? "partial" : "failed", error, hunt, termination };
}

function fightStop(
  mob: string,
  outcome: Exclude<CombatOutcome, { kind: "died" | "target_lost" }>,
  signal?: AbortSignal,
): string {
  switch (outcome.kind) {
    case "unreachable":
      return huntMobOutcomes.approachStopped(mob, outcome.observation);
    case "capability_blocked":
      return `[HUNT_CAPABILITY_BLOCKED] ${outcome.reason}: ${outcome.observation}`;
    case "defence_required":
      return `[HUNT_DEFENCE_REQUIRED] ${outcome.observation}`;
    case "failed":
      return huntMobOutcomes.attackFailed(mob, outcome.observation);
    case "bot_died":
      return huntMobOutcomes.botDied(mob);
    case "cancelled":
      signal?.throwIfAborted();
      return huntMobOutcomes.combatStopped(mob);
  }
}

function pursuitStop(request: HuntMobRequest, result: HuntResult, gained: number): string {
  switch (result.status) {
    case "stopped":
    case "capability_blocked":
      return result.reason ?? huntMobOutcomes.combatStopped(request.mobName);
    case "unreachable":
      return huntMobOutcomes.approachStopped(request.mobName, result.reason ?? "no route reached it");
    default:
      return huntMobOutcomes.noLoadedTarget(request.mobName, request.dropName, gained, request.count);
  }
}

function settleInventory(bot: Bot, drop: HuntDrop, observation: HuntObservation): boolean {
  observation.inventoryAfter = bot.inventory.count(drop.id, null);
  return observation.inventoryAfter - observation.inventoryBefore >= observation.requested;
}

interface HuntEngagement {
  readonly bot: Bot;
  readonly request: HuntMobRequest;
  readonly drop: HuntDrop;
  readonly observation: HuntObservation;
  readonly dependencies: HuntMobDependencies;
  readonly context: ActionContext;
  readonly ground: Position3;
  readonly anchor?: Position3;
}

async function fightAndCollect(fight: HuntEngagement, targetId: number): Promise<EngagementOutcome> {
  const { bot, request, drop, observation, dependencies, context } = fight;
  const target = bot.entities[targetId];
  if (!target?.isValid) return { kind: "target_lost" };
  observation.targetsEngaged += 1;
  const dropEntityBaseline = snapshotEntityIds(bot);
  const dropInventoryBefore = observation.inventoryAfter;
  const { outcome, deathPosition } = await dependencies.engageTarget(target, context, fight.ground);
  observation.attacks += outcome.attacks;
  observation.projectileGuards += outcome.projectileGuards;
  for (const style of outcome.stylesUsed) observation.combatStyles.add(style);

  if (outcome.kind === "target_lost" || outcome.kind === "unreachable") {
    await dependencies.gatherLoadedDrops(drop, context, fight.anchor);
    if (settleInventory(bot, drop, observation)) return { kind: "defeated" };
  }

  if (outcome.kind === "target_lost") return { kind: "target_lost" };
  if (outcome.kind === "unreachable") return { kind: "unreachable", reason: outcome.observation };
  if (outcome.kind !== "died") {
    observation.stopReason = outcome.kind === "capability_blocked" ? "capability_blocked" : "execution_failed";
    return { kind: "stopped", reason: fightStop(request.mobName, outcome, context.signal) };
  }
  observation.targetDeathsObserved += 1;
  const died = deathPosition ?? positionOf(target);

  if (!settleInventory(bot, drop, observation)) {
    const pickup = await dependencies.collectDropAfterDeath(
      {
        dropName: drop.name,
        dropId: drop.id,
        inventoryBefore: dropInventoryBefore,
        entityBaseline: dropEntityBaseline,
        deathPosition: died,
        ...(fight.anchor && { anchor: fight.anchor }),
      },
      context,
    );
    settleInventory(bot, drop, observation);
    if (pickup.kind === "inventory_full") {
      observation.stopReason = "inventory_full";
      return { kind: "stopped", reason: pickup.reason };
    }
    if (pickup.kind === "not_collected") return { kind: "defeated" };
  }
  if (!fight.anchor) observation.otherDropsCollected += await dependencies.sweepDropsAfterDeath(
    { entityBaseline: dropEntityBaseline, deathPosition: died },
    context,
  );
  return { kind: "defeated" };
}

export async function huntMob(
  bot: Bot,
  request: HuntMobRequest,
  context: ActionContext,
  dependencies: HuntMobDependencies,
): Promise<HuntMobResult> {
  const lifetime = new AbortController();
  try {
    return await beginHuntMob(bot, request, dependencies, lifetime.signal)(context);
  } finally {
    lifetime.abort();
  }
}

function beginHuntMob(
  bot: Bot,
  request: HuntMobRequest,
  dependencies: HuntMobDependencies,
  lifetime: AbortSignal,
  observe: ObserveRequest = () => {},
  budgets = new Budgets(),
) {
  const mob = bot.registry.entitiesByName[request.mobName];
  const drop = bot.registry.itemsByName[request.dropName];
  const inventoryBefore = drop ? bot.inventory.count(drop.id, null) : 0;
  const ground = bot.entity.position.clone();
  const anchor = typeof request.campSpawner === "object"
    ? new Vec3(request.campSpawner.x, request.campSpawner.y, request.campSpawner.z)
    : request.campSpawner ? closestLoadedSpawner(bot) ?? undefined : undefined;
  const anchorAdmitted = !anchor || bot.blockAt(anchor)?.name === "spawner";
  const camp = request.campSpawner ? dependencies.createCamp(request.observeForMs, anchor) : null;
  const inCamp = (position: Vec3) => !anchor || position.distanceTo(anchor) <= SPAWNER_ADMISSION_RADIUS;
  const observation: HuntObservation = {
    stopReason: "execution_failed",
    drops: observeHuntDrops(bot, request.dropName, lifetime),
    mob: request.mobName,
    drop: request.dropName,
    requested: request.count,
    inventoryBefore,
    inventoryAfter: inventoryBefore,
    targetsEngaged: 0,
    selectedTargetId: null,
    targetChanges: [],
    targetDeathsObserved: 0,
    attacks: 0,
    combatStyles: new Set(),
    projectileGuards: 0,
    otherDropsCollected: 0,
    loadedTargets: () => loadedTargets(bot, request.mobName, mob?.id),
  };
  let phase: { kind: "collecting" | "observing" } | { kind: "finishing"; result: HuntAttemptResult } = {
    kind: "collecting",
  };
  let observationStartedAt: number | null = null;
  let handedOff = false;
  observe(() => {
    const current = drop ? bot.inventory.count(drop.id, null) : 0;
    const selected = phase.kind === "collecting" && observation.selectedTargetId !== null
      ? bot.entities[observation.selectedTargetId] : undefined;
    const separation = selected?.isValid && mob && selected.entityType === mob.id && selected.position && bot.entity?.position
      ? selected.position.distanceTo(bot.entity.position) : null;
    const selectedTargetDistance = separation !== null && Number.isFinite(separation) && separation >= 0 ? separation : null;
    return {
      baseline: { item: request.dropName, count: inventoryBefore },
      checkpoint: {
        phase: phase.kind,
        selectedTargetId: observation.selectedTargetId,
        selectedTargetDistance,
        attacks: observation.attacks,
        targetDeathsObserved: observation.targetDeathsObserved,
        inventory: current,
        gained: current - inventoryBefore,
        requested: request.count,
        observationStartedAt,
        observationUntil: observationStartedAt === null ? null : observationStartedAt + request.observeForMs,
        camp: camp?.snapshot ?? null,
      },
      completion: {
        kind: "current",
        observed: current - inventoryBefore >= request.count && handedOff,
        owes: `Net gain of ${request.count} ${request.dropName} still carried, followed by an observed safe handoff.`,
      },
    };
  });

  const run = async (context: ActionContext): Promise<HuntAttemptResult> => {
    context.signal?.throwIfAborted();

    if (!mob) return stoppedResult(huntMobOutcomes.unknownMob(request.mobName), observation, "invalid_request");
    if (!drop) return stoppedResult(huntMobOutcomes.unknownDrop(request.dropName), observation, "invalid_request");
    if (!anchorAdmitted)
      return stoppedResult("[HUNT_SPAWNER_UNAVAILABLE] The exact spawner is not currently loaded and observed.", observation, "spawner_unavailable");
    const quarry: HuntDrop = { name: request.dropName, id: drop.id };
    const settled = () => settleInventory(bot, quarry, observation);
    if (!settled()) await dependencies.gatherLoadedDrops(quarry, context, anchor);
    if (settled()) return { status: "succeeded", hunt: huntEvidence(observation), termination: "quantity_collected" };
    const missingSpawner = camp?.unavailable();
    if (missingSpawner) return stoppedResult(missingSpawner.reason, observation, missingSpawner.termination);

    const fight: HuntEngagement = { bot, request, drop: quarry, observation, dependencies, context, ground, ...(anchor && { anchor }) };
    const inventoryStop = () =>
      hasInventorySpaceFor(bot.inventory, new Set([quarry.name]))
        ? null
        : `[INVENTORY_FULL] No free slot or matching stack space for ${quarry.name}.`;

    const initialInventoryStop = inventoryStop();
    if (!settled() && initialInventoryStop) return stoppedResult(initialInventoryStop, observation, "inventory_full");

    const pursuit = await dependencies.pursue({
      ground,
      matches: (entity) => entity.entityType === mob.id && entity.isValid && inCamp(entity.position),
      compareTargets: (left, right) => compareCollectionTargets(bot, left, right),
      isSatisfied: settled,
      contactRange: HOSTILE_CONTACT_RANGE,
      ...(request.mobName === "enderman" && {
        reconsiderApproach: true,
        targetTier: (target: Bot["entities"][number]) => collectionTargetSafetyTier(bot, target),
      }),
      ...(context.signal && { signal: context.signal }),
      onTargetChanged: ({ previous, selected, reason }) => {
        const from = observation.selectedTargetId;
        if (from !== null && from !== selected.id)
          observation.targetChanges.push({
            fromTargetId: from,
            toTargetId: selected.id,
            position: selected.position,
            distance: Number(selected.distance.toFixed(1)),
            reason: previous ? reason : "The hunt resumed after interruption and selected from current observations.",
          });
        observation.selectedTargetId = selected.id;
      },
      engage: async (targetId) => {
        if (!settled()) await dependencies.gatherLoadedDrops(quarry, context, anchor);
        if (settled()) return { kind: "defeated" };
        const full = inventoryStop();
        if (full) observation.stopReason = "inventory_full";
        return full ? { kind: "stopped", reason: full } : fightAndCollect(fight, targetId);
      },
    });

    if (pursuit.status === "no_targets" && !settled()) await dependencies.gatherLoadedDrops(quarry, context, anchor);

    const met = settled();
    const evidence = huntEvidence(observation);
    if (met) return { status: "succeeded", hunt: evidence, termination: "quantity_collected" };
    if (pursuit.status === "no_targets") observation.stopReason = "no_loaded_targets";
    if (pursuit.status === "unreachable") observation.stopReason = "targets_unreachable";
    if (pursuit.status === "capability_blocked") observation.stopReason = "capability_blocked";
    return stoppedResult(pursuitStop(request, pursuit, evidence.gained), observation);
  };

  return async (context: ActionContext): Promise<HuntMobResult> => {
    try {
      const available = () =>
        Object.values(bot.entities).some((entity) => entity.isValid && entity.entityType === mob?.id && inCamp(entity.position)) ||
        (drop !== undefined && settleInventory(bot, { name: request.dropName, id: drop.id }, observation));
      while (phase.kind !== "finishing") {
        phase = { kind: "collecting" };
        if (available()) camp?.hunting();
        const result = await run(context);
        context.signal?.throwIfAborted();
        if (result.termination === "no_loaded_targets" && camp) {
          phase = { kind: "observing" };
          const failure = await camp.waitForQuarry(available, context.signal ?? lifetime);
          if (!failure) continue;
          phase = { kind: "finishing", result: stoppedResult(failure.reason, observation, failure.termination) };
          break;
        }
        if (result.termination === "no_loaded_targets" && request.observeForMs > 0) {
          observationStartedAt ??= Date.now();
          phase = { kind: "observing" };
          using window = budgets.attempt({
            name: "quarry_observation",
            scope: `request:${request.mobName}:${observationStartedAt}`,
            unit: "milliseconds",
            limit: request.observeForMs,
            measure: Date.now,
            startedAt: observationStartedAt,
            exhaustion:
              "Return partial inventory and observation_exhausted after a final observation and safe handoff.",
          });
          const remaining = window.remaining;
          const appeared =
            remaining > 0 &&
            (await waitForSignal(() => available() || null, bot, ["entitySpawn", "entityUpdate", "physicsTick"], {
              context,
              timeoutMs: remaining,
            }));
          context.signal?.throwIfAborted();
          if (appeared || available()) continue;
          phase = {
            kind: "finishing",
            result: stoppedResult(
              "[HUNT_OBSERVATION_EXHAUSTED] No loaded quarry or requested inventory gain was observed before the requested observation window ended.",
              observation,
              "observation_exhausted",
            ),
          };
          break;
        }
        phase = { kind: "finishing", result };
      }
      const result = phase.result;
      handedOff = false;
      const handoff = await dependencies.finish(context.signal ?? lifetime);
      const quantityStillCarried = drop && settleInventory(bot, { name: request.dropName, id: drop.id }, observation);
      handedOff = handoff.kind === "safe" && Boolean(quantityStillCarried);
      const settledResult: HuntAttemptResult =
        result.status === "succeeded" && !quantityStillCarried
          ? stoppedResult(
              "[HUNT_INVENTORY_CHANGED] The requested net inventory gain is no longer carried after protection.",
              observation,
              "inventory_changed",
            )
          : { ...result, hunt: huntEvidence(observation) };
      if (handoff.kind === "unsafe")
        return {
          ...settledResult,
          handoff,
          status: settledResult.hunt.gained > 0 ? "partial" : "failed",
          error: `${settledResult.status === "succeeded" ? "Requested items collected." : settledResult.error} [HUNT_UNSAFE_HANDOFF] ${handoff.reason}`,
        };
      return { ...settledResult, handoff };
    } catch (cause) {
      if (!context.signal?.aborted) throw cause;
      if (drop) settleInventory(bot, { name: request.dropName, id: drop.id }, observation);
      const reason: unknown = context.signal.reason;
      const interruption = reason instanceof Error ? reason.message : String(reason);
      const message =
        phase.kind === "finishing" && phase.result.status !== "succeeded"
          ? `${phase.result.error} [HUNT_HANDOFF_INTERRUPTED] ${interruption}`
          : interruption;
      return {
        ...stoppedResult(message, observation, phase.kind === "finishing" ? phase.result.termination : "interrupted"),
        handoff: { kind: "interrupted", reason: message },
      };
    }
  };
}

const MAX_LISTED_TARGETS = 16;

function coordinate(position: { x: number; y: number; z: number }): string {
  const axis = (value: number) => String(Math.round(value * 10) / 10);
  return `${axis(position.x)},${axis(position.y)},${axis(position.z)}`;
}

export function formatHuntMobResult(result: HuntMobResult): string {
  const { hunt } = result;
  const styles = hunt.combatStyles.length > 0 ? hunt.combatStyles.join(", ") : "none";
  const evidence = [
    `- Collection outcome: ${result.termination}.`,
    `- Handoff: ${result.handoff.kind === "safe" ? `observed ${result.handoff.basis} at ${JSON.stringify(result.handoff.position)}` : `${result.handoff.kind}: ${result.handoff.reason}`}.`,
    `Observed **${hunt.drop} ${hunt.gained}/${hunt.requested}** while intentionally hunting loaded \`${hunt.mob}\`.`,
    ...(hunt.drop === "arrow"
      ? ["- Bow policy: bow use was temporarily disabled for this arrow hunt, including defensive interruptions. The hunt restriction is released when the request ends; the survival policy's combat permissions apply again, including any existing bow prohibition."]
      : []),
    `- Inventory: ${hunt.inventoryBefore} → ${hunt.inventoryAfter}`,
    `- Engagement attempts: ${hunt.targetsEngaged}; retargets: ${hunt.retargets}`,
    ...hunt.targetChanges.map((change) => `- Target #${change.fromTargetId} → #${change.toTargetId}: ${change.reason}`),
    `- Target deaths observed: ${hunt.targetDeathsObserved}`,
    `- Attacks: ${hunt.attacks}; combat styles: ${styles}; ranged windups met with the shield: ${hunt.projectileGuards}`,
    `- Other drops picked up: ${hunt.otherDropsCollected}`,
    `- Items still lying loaded at return (not kill attribution): ${
      hunt.drops.length === 0
        ? "none"
        : hunt.drops
            .map(
              (drop) =>
                `#${drop.id} ${drop.item} ×${drop.observedCount} at ${coordinate(drop.position)}` +
                ` (in ${drop.blocks.atPosition ?? "unknown"}, above ${drop.blocks.belowPosition ?? "unknown"}` +
                `; last seen ${drop.observedAt})`,
            )
            .join("; ")
    }`,
    `- Loaded ${hunt.mob} at return: ${
      hunt.targets.length === 0
        ? "none"
        : hunt.targets
            .slice(0, MAX_LISTED_TARGETS)
            .map((target) => `#${target.id} at ${target.x},${target.y},${target.z} (${target.distance} blocks)`)
            .join("; ") +
          (hunt.targets.length > MAX_LISTED_TARGETS ? `; +${hunt.targets.length - MAX_LISTED_TARGETS} more farther away` : "")
    }`,
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

export function createCollectMobDropAction(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  discarded: DiscardedItems,
  dependencies: HuntMobDependencies = huntMobDependencies(bot, navigation, combat, discarded),
  budgets = new Budgets(),
) {
  return defineAction({
    checkpointSchema: huntCheckpointSchema,
    name: COLLECT_MOB_DROP,
    description: COLLECT_MOB_DROP_DESCRIPTION,
    inputSchema: huntMobInputSchema,
    resultSchema: huntMobResultSchema,
    formatResult: formatHuntMobResult,
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    parse: parseHuntMobRequest,
    begin: (request, lifetime, observe) => {
      if (request.dropName === "arrow") combat.policy.reserveArrows(lifetime);
      combat.policy.declareQuarry(lifetime, request.mobName);
      return beginHuntMob(bot, request, dependencies, lifetime, observe, budgets);
    },
  });
}
