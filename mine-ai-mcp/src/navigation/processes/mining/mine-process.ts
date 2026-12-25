import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3, cellKey } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT, visibleBlockAim } from "../../../world/block-visibility.js";
import { stepIntoPickupReach } from "../../steering/pickup-approach.js";
import type { useItemAt } from "../../../world/procedures/item-use.js";
import { HORIZONTAL, isLiquidSource, sourceInSight, USE_RAY_REACH } from "../../../world/liquid.js";
import { findLoadedBlockPositions } from "../../../world/loaded-block-scan.js";
import type { PlaceIntoCell } from "../../../world/procedures/placement.js";
import { excavateGoal } from "../../goals/excavate.js";
import { anyGoal, exactBlockGoal, itemPickupGoal, nearGoal } from "../../goals/index.js";
import { describeCalculationFailure } from "../../orchestration/process-events.js";
import type { BlockPosition } from "../../../utils/geometry.js";
import type { BreakBlockInPlace } from "../../execution/in-place-break.js";
import type { Goal } from "../../goals/goal.js";
import type { MovementPolicy } from "../../movements/policy.js";
import type { Navigate, NavigationResult } from "../../navigate.js";
import { blockReader, observeMineflayerBlock } from "../../mineflayer/world.js";
import { isSafeSupport } from "../../world/block-geometry.js";
import { PICKUP_OVERLAP_MARGIN, stanceReachesItem, withinItemPickupReach } from "../../world/item-geometry.js";
import { admitsDive, openWaterSurface } from "../../world/swimming.js";
import { holdWaterPosition } from "../../steering/hold-water-position.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { DIG_REACH } from "../../movements/excavation.js";
import { branchMiningGoal } from "./block-exploration.js";
import { carriesWaterBucket, CAST_REACH, castOntoPool } from "./cast-obsidian.js";
import { CastTargets } from "./cast-targets.js";
import { DROP_PICKUP_TIMEOUT_MS, MineDropTracker } from "./mine-drops.js";
import { clearMiningWater } from "./mining-water.js";
import { waterMiningStance } from "../../world/water.js";
import { lavaClosuresOf, lavaFacesOf, type MineTargetDecision } from "./target-safety.js";
import { droppedItemCount, droppedItemName } from "../../../world/dropped-items.js";
import { isAir } from "../../../world/block-classification.js";

export type MinecraftBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

export const MAX_MINE_TARGETS = 64;

const GOAL_UPDATE_MS = 250;
const MAX_FRUITLESS_STOPS = 5;

const POOL_GOAL_LIPS = 8;

const LANDING_TICKS = 20;

function targetInSight(bot: Bot, eye: Vec3, position: BlockPosition): boolean {
  const block = bot.blockAt(asVec3(position));
  return (
    block !== null &&
    visibleBlockAim(bot.world, eye, position, DIG_REACH, observeMineflayerBlock(block).collisionShapes) !== null
  );
}

export interface MineBlockTarget {
  readonly position: BlockPosition;
  readonly kind: "block";
  readonly routeMayBreak: boolean;
  readonly excludedStances: ReadonlySet<string>;
}

export interface MineDropTarget {
  readonly position: BlockPosition;
  readonly kind: "drop";
  readonly entityId: number;
}

export interface MineAnticipatedDropTarget {
  readonly position: BlockPosition;
  readonly kind: "anticipated_drop";
}

export interface MineSettlingDropTarget {
  readonly position: BlockPosition;
  readonly kind: "settling_drop";
  readonly entityId: number;
}

export interface MinePoolTarget {
  readonly position: BlockPosition;
  readonly kind: "pool";
  readonly sources: readonly BlockPosition[];
  readonly excludedStances: ReadonlySet<string>;
}

export interface MineWaterTarget {
  readonly kind: "water";
  readonly position: BlockPosition;
  readonly excludedStances: ReadonlySet<string>;
}

type WaterRecovery =
  | { readonly kind: "none" }
  | { readonly kind: "casting" }
  | { readonly kind: "pending"; readonly target: MineWaterTarget }
  | { readonly kind: "failed"; readonly reason: string };

export type MineTarget =
  | MineBlockTarget
  | MineDropTarget
  | MineAnticipatedDropTarget
  | MineSettlingDropTarget
  | MinePoolTarget
  | MineWaterTarget;

export interface MineRequest {
  readonly ignoredDropIds?: ReadonlySet<number>;
  readonly matches: (block: MinecraftBlock) => boolean;
  readonly canMine: (block: MinecraftBlock) => MineTargetDecision;
  readonly matchingStateIds: ReadonlySet<number>;
  readonly exactTarget?: BlockPosition;
  readonly collects: (itemName: string) => boolean;
  readonly isSatisfied: () => boolean;
  readonly observedInventoryGain: () => number;
  readonly requested: number;
  readonly movements: MovementPolicy;
  readonly castSearchRadius: number;
  readonly explore: boolean;
  readonly maximumBreaks: number;
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  readonly onTargets?: (targets: readonly MineTarget[]) => void;
  readonly onBroken?: (position: BlockPosition) => void;
  readonly now?: () => number;
  readonly breakInPlace: BreakBlockInPlace;
  readonly placeInto: PlaceIntoCell;
  readonly cast: typeof useItemAt | null;
  readonly route: Navigate;
}

export type MineResult = {
  readonly status: "satisfied" | "no_targets" | "unreachable" | "exhausted" | "stopped";
  readonly broken: readonly BlockPosition[];
  readonly reason: string | null;
};

function targetIdentity(target: MineTarget): string {
  switch (target.kind) {
    case "block":
      return `block:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
    case "drop":
      return `drop:${target.entityId}`;
    case "anticipated_drop":
      return `anticipated:${cellKey(target.position)}`;
    case "settling_drop":
      return `settling:${target.entityId}`;
    case "water":
      return `water:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
    case "pool":
      return `pool:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
  }
}

function isDropTarget(
  target: MineTarget,
): target is MineDropTarget | MineAnticipatedDropTarget | MineSettlingDropTarget {
  return target.kind === "drop" || target.kind === "anticipated_drop" || target.kind === "settling_drop";
}

function isPendingDrop(target: MineTarget): target is MineAnticipatedDropTarget | MineSettlingDropTarget {
  return target.kind === "anticipated_drop" || target.kind === "settling_drop";
}

const AWAIT_PENDING_DROPS: Goal = {
  resolve: () => ({
    kind: "active",
    revision: "await-pending-drops",
    heuristic: () => 0,
    isSatisfied: () => true,
  }),
};

function workingCells(bot: Bot, target: MineBlockTarget, movements: MovementPolicy): readonly BlockPosition[] {
  const position = target.position;
  const read = blockReader(bot);
  return [
    { x: position.x + 1, y: position.y - 1, z: position.z },
    { x: position.x - 1, y: position.y - 1, z: position.z },
    { x: position.x, y: position.y - 1, z: position.z + 1 },
    { x: position.x, y: position.y - 1, z: position.z - 1 },
    { x: position.x + 1, y: position.y, z: position.z },
    { x: position.x - 1, y: position.y, z: position.z },
    { x: position.x, y: position.y, z: position.z + 1 },
    { x: position.x, y: position.y, z: position.z - 1 },
    { x: position.x, y: position.y + 1, z: position.z },
    { x: position.x + 1, y: position.y + 1, z: position.z },
    { x: position.x - 1, y: position.y + 1, z: position.z },
    { x: position.x, y: position.y + 1, z: position.z + 1 },
    { x: position.x, y: position.y + 1, z: position.z - 1 },
  ].filter((cell) => {
    const head = bot.blockAt(new Vec3(cell.x, cell.y + 1, cell.z));
    if (!head || target.excludedStances.has(cellKey(cell))) return false;
    if (head.name !== "water") return true;
    if (!movements.allowSwimming || !isSafeSupport(read(cell.x, cell.y - 1, cell.z))) return false;
    const surface = openWaterSurface(read, cell);
    if (!surface) return false;
    const block = read(position.x, position.y, position.z);
    const tool = movements.evaluateBreak(block, position, { blockAt: read, revision: 0, subscribe: () => () => {} }).tool;
    const work = movements.digTimeEstimator.estimate(block, tool, {
      submergedAtEyes: true, onGround: true, aquaAffinity: false, effects: {},
    });
    return admitsDive(read, cell, { origin: surface, airTicks: 300 }, work + 20);
  });
}

interface MineScan {
  readonly targets: readonly MineTarget[];
  readonly rejections: ReadonlyMap<string, number>;
}

function rejectionSummary(rejections: ReadonlyMap<string, number>): string {
  const total = [...rejections.values()].reduce((sum, count) => sum + count, 0);
  const detail = [...rejections.entries()]
    .sort(([, left], [, right]) => right - left)
    .map(([reason, count]) => (count === 1 ? reason : `${reason} (×${count})`))
    .join("; ");
  return `${total} loaded matching block(s) cannot be mined: ${detail}`;
}

interface MineBlacklist {
  readonly blockCells: ReadonlySet<string>;
  readonly blockStances: ReadonlyMap<string, ReadonlySet<string>>;
  readonly dropEntities: ReadonlySet<number>;
}

function scan(bot: Bot, request: MineRequest, blacklist: MineBlacklist): MineScan {
  const feet = bot.entity?.position ?? new Vec3(0, 64, 0);
  const positions = request.exactTarget
    ? [request.exactTarget]
    : findLoadedBlockPositions(bot, {
        center: feet,
        stateIds: request.matchingStateIds,
        limit: 256,
      });
  const blocks: MineBlockTarget[] = [];
  const rejections = new Map<string, number>();
  for (const position of positions) {
    const key = cellKey(position);
    if (blacklist.blockCells.has(key)) continue;
    const block = bot.blockAt(asVec3(position));
    if (block === null || !request.matches(block)) continue;
    const decision = request.canMine(block);
    if (decision.kind !== "mineable") {
      rejections.set(decision.reason, (rejections.get(decision.reason) ?? 0) + 1);
      continue;
    }
    blocks.push({
      position: block.position,
      kind: "block",
      routeMayBreak: decision.routeMayBreak,
      excludedStances: blacklist.blockStances.get(key) ?? new Set(),
    });
    if (blocks.length === MAX_MINE_TARGETS) break;
  }

  const drops = Object.values(bot.entities ?? {})
    .filter((entity) => {
      const name = droppedItemName(entity);
      return name !== null && request.collects(name);
    })
    .filter((entity) => !blacklist.dropEntities.has(entity.id) && !request.ignoredDropIds?.has(entity.id))
    .map((entity) => ({ position: entity.position.floored(), kind: "drop" as const, entityId: entity.id }));

  const seen = new Set<string>();
  const targets = [...drops, ...blocks]
    .filter((target) => {
      const identity = targetIdentity(target);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    .sort((left, right) => feet.distanceSquared(asVec3(left.position)) - feet.distanceSquared(asVec3(right.position)))
    .slice(0, MAX_MINE_TARGETS);
  return { targets, rejections };
}

function castStance(target: MinePoolTarget, feet: BlockPosition): boolean {
  return (
    !target.excludedStances.has(cellKey(feet)) &&
    target.sources
      .slice(0, POOL_GOAL_LIPS)
      .some((source) => feet.y > source.y && asVec3(feet).distanceTo(asVec3(source)) <= CAST_REACH)
  );
}

function waterStance(bot: Bot, target: MineWaterTarget, feet: BlockPosition): boolean {
  return (
    !target.excludedStances.has(cellKey(feet)) &&
    sourceInSight(bot, new Vec3(feet.x + 0.5, feet.y + STANDING_EYE_HEIGHT, feet.z + 0.5), asVec3(target.position))
  );
}

function coalesce(
  bot: Bot,
  target: Exclude<MineTarget, MineAnticipatedDropTarget | MineSettlingDropTarget>,
  movements: MovementPolicy,
): Goal {
  if (target.kind === "drop") return itemPickupGoal({ id: target.entityId });
  if (target.kind === "water") {
    const approach = nearGoal(target.position, USE_RAY_REACH + STANDING_EYE_HEIGHT);
    return {
      resolve(observation) {
        const goal = approach.resolve(observation);
        if (goal.kind !== "active") return goal;
        return {
          ...goal,
          revision: targetIdentity(target),
          isSatisfied: (node) => waterStance(bot, target, node.feet),
        };
      },
    };
  }
  if (target.kind === "pool") {
    const approach = anyGoal(target.sources.slice(0, POOL_GOAL_LIPS).map((source) => nearGoal(source, CAST_REACH)));
    return {
      resolve(observation) {
        const goal = approach.resolve(observation);
        if (goal.kind !== "active") return goal;
        return {
          ...goal,
          revision: targetIdentity(target),
          isSatisfied: (node) => castStance(target, node.feet),
        };
      },
    };
  }
  if (!target.routeMayBreak) return anyGoal(workingCells(bot, target, movements).map(exactBlockGoal));
  return excavateGoal(target.position);
}

async function sealLavaFaces(
  bot: Bot,
  request: MineRequest,
  position: BlockPosition,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const cell of lavaClosuresOf(bot, position)) {
    const placed = await request.placeInto(bot, cell, { ...(signal && { signal }) });
    if (placed.kind === "failed") {
      const what = bot.blockAt(asVec3(cell))?.name === "lava" ? "the lava" : "the floor over lava";
      return `${what} at ${cellKey(cell)} could not be closed: ${placed.error}`;
    }
  }
  return null;
}

async function castTouchingSources(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  position: BlockPosition,
  signal?: AbortSignal,
): Promise<boolean> {
  const useItem = request.cast;
  if (useItem === null || !carriesWaterBucket(bot)) return false;
  const sources = lavaFacesOf(bot, position).filter(
    (face) => isLiquidSource(bot, bot.blockAt(asVec3(face)), "lava") && targeting.mayCastTouching(face),
  );
  if (sources.length === 0) return false;
  targeting.castTouching(sources);
  const physics = { useItem, breakInPlace: request.breakInPlace, movements: request.movements, ...(signal && { signal }) };
  targeting.beginCast();
  let outcome;
  try {
    outcome = await castOntoPool(bot, physics, sources, { openSightLine: false });
  } finally {
    targeting.endCast();
  }
  if (outcome.kind !== "cast") return false;
  if (!outcome.waterRecovered) targeting.recoverWater(outcome.landing);
  targeting.refresh();
  return outcome.obsidianFormed > 0 || !outcome.waterRecovered;
}

async function breakTargetInPlace(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  target: MineTarget,
  signal?: AbortSignal,
): Promise<void> {
  const workingFeet = bot.entity.position.floored();
  if (await castTouchingSources(bot, request, targeting, target.position, signal)) return;
  const water = await clearMiningWater(bot, target.position, request.placeInto, request.cast, signal);
  if (water !== null) {
    if (target.kind === "block") targeting.excludeBlockStance(target, workingFeet);
    targeting.lastReason = water;
    return;
  }
  const seal = await sealLavaFaces(bot, request, target.position, signal);
  if (seal !== null) {
    targeting.blacklist(target, seal);
    return;
  }
  for (let tick = 0; tick < LANDING_TICKS && !bot.entity.onGround && Reflect.get(bot.entity, "isInWater") !== true; tick++) {
    await waitForPhysicsTicks(bot, 1, signal ?? new AbortController().signal);
  }
  const swing = await request.breakInPlace({ movements: request.movements, position: target.position, signal });
  if (swing.status === "failed") {
    targeting.blacklist(target, swing.reason);
    return;
  }
  targeting.refresh();
}

async function sealAndBreakInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if ((!bot.entity.onGround && Reflect.get(bot.entity, "isInWater") !== true) || targeting.isSatisfied()) return false;
  if (targeting.broken.length >= request.maximumBreaks) return false;
  if (targeting.targets().some(isDropTarget)) return false;
  const feet = bot.entity.position.floored();
  const eye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
  const currentNeedsPreparation = bot.blockAt(feet)?.name === "water" &&
    !waterMiningStance(blockReader(bot), feet, bot.entity.onGround);
  const target = targeting
    .targets()
    .find(
      (candidate) =>
        candidate.kind === "block" &&
        (!candidate.routeMayBreak || currentNeedsPreparation) &&
        workingCells(bot, candidate, request.movements).some((cell) => cellKey(cell) === cellKey(feet)) &&
        targetInSight(bot, eye, candidate.position),
    );
  if (!target) return false;
  if (!bot.entity.onGround && bot.blockAt(bot.entity.position.offset(0, 1.62, 0))?.name === "water") {
    const release = holdWaterPosition(bot, signal, (control, active) =>
      bot.setControlState(control, control === "jump" ? false : active));
    try {
      for (let tick = 0; tick < 60 && !bot.entity.onGround; tick++)
        await waitForPhysicsTicks(bot, 1, signal ?? new AbortController().signal);
    } finally { release(); }
    if (!bot.entity.onGround) return false;
  }
  await breakTargetInPlace(bot, request, targeting, target, signal);
  return true;
}

async function breakBesideDrops(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!bot.entity.onGround || Reflect.get(bot.entity, "isInWater") === true || targeting.isSatisfied()) return false;
  if (targeting.broken.length >= request.maximumBreaks) return false;
  const position = bot.entity.position;
  const drops = targeting.targets().filter((target) => target.kind === "drop");
  if (drops.length === 0) return false;
  let lying = 0;
  for (const drop of drops) {
    const entity = bot.entities[drop.entityId];
    if (!entity || !withinItemPickupReach(position, entity)) return false;
    lying += droppedItemCount(entity);
  }
  if (request.observedInventoryGain() + lying >= request.requested) return false;
  const feet = position.floored();
  const eye = position.offset(0, STANDING_EYE_HEIGHT, 0);
  const supports = new Set(drops.map((drop) => cellKey({ ...drop.position, y: drop.position.y - 1 })));
  const target = targeting.deferredBlocks.find(
    (candidate) =>
      candidate.routeMayBreak &&
      candidate.position.y >= feet.y &&
      !supports.has(cellKey(candidate.position)) &&
      workingCells(bot, candidate, request.movements).some((cell) => cellKey(cell) === cellKey(feet)) &&
      targetInSight(bot, eye, candidate.position),
  );
  if (!target) return false;
  await breakTargetInPlace(bot, request, targeting, target, signal);
  return true;
}

async function castInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const useItem = request.cast;
  if (useItem === null || bot.entity.onGround !== true || targeting.isSatisfied()) return false;
  const feet = bot.entity.position.floored();
  const target = targeting.targets().find((candidate) => candidate.kind === "pool" && castStance(candidate, feet));
  if (target?.kind !== "pool") return false;

  const physics = {
    useItem,
    breakInPlace: request.breakInPlace,
    movements: request.movements,
    ...(signal && { signal }),
  };
  targeting.beginCast();
  let outcome;
  try {
    outcome = await castOntoPool(bot, physics, target.sources);
  } finally {
    targeting.endCast();
  }
  if (outcome.kind === "reposition") {
    targeting.excludeCastStance(target, feet, outcome.reason);
    return true;
  }
  if (outcome.kind === "failed") {
    targeting.blacklist(target, `the lava at ${cellKey(target.position)} could not be cast: ${outcome.reason}`);
    return true;
  }
  if (outcome.obsidianFormed === 0) {
    targeting.blacklist(target, `the pour into ${cellKey(outcome.landing)} formed no obsidian`);
  }
  if (!outcome.waterRecovered) targeting.recoverWater(outcome.landing);
  targeting.refresh();
  return true;
}

async function recoverWaterInReach(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  signal?: AbortSignal,
): Promise<boolean> {
  const target = targeting.targets().find((candidate) => candidate.kind === "water");
  if (target?.kind !== "water" || request.cast === null) return false;
  const feet = bot.entity.position.floored();
  if (
    !waterStance(bot, target, feet) ||
    !sourceInSight(bot, bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0), asVec3(target.position))
  )
    return false;
  const bucket = bot.inventory.items().find((item) => item.name === "bucket");
  if (!bucket) {
    targeting.blacklist(target, "the cast water remains in the world, but no empty bucket is carried");
    return true;
  }
  const outcome = await request.cast(bot, {
    item: bucket,
    lookAt: asVec3(target.position).offset(0.5, 0.9, 0.5),
    expectedHeldItem: "water_bucket",
    expectedCells: [{ position: target.position, matches: (block) => !isLiquidSource(bot, block, "water") }],
    ...(signal && { signal }),
  });
  if (outcome.kind === "failed") targeting.excludeWaterStance(target, feet, outcome.error);
  targeting.refresh();
  return true;
}

class MineTargeting {
  #water: WaterRecovery = { kind: "none" };
  readonly #blockBlacklist = new Set<string>();
  readonly #blockStances = new Map<string, ReadonlySet<string>>();
  readonly #casts: CastTargets;
  readonly #touchingCasts = new Set<string>();
  readonly #dropBlacklist = new Set<number>();
  readonly #anticipatedDropBlacklist = new Set<string>();
  readonly #drops: MineDropTracker;
  #targets: readonly MineTarget[] = [];
  #goal: Goal | null = null;
  #branchGoal: Goal | null = null;
  #branchFailure: string | null = null;
  #knownBlocks: readonly BlockPosition[] = [];
  #refreshedAtMs = Number.NEGATIVE_INFINITY;
  readonly #now: () => number;
  #announced = "";
  rejections: ReadonlyMap<string, number> = new Map();
  readonly broken: BlockPosition[] = [];
  lastReason: string | null = null;
  deferredBlocks: readonly MineBlockTarget[] = [];

  dropInFlight(entityId: number): boolean {
    return this.#drops.inFlight(entityId);
  }

  constructor(
    private readonly bot: Bot,
    private readonly request: MineRequest,
  ) {
    this.#now = request.now ?? Date.now;
    this.#casts = new CastTargets(bot, request, MAX_MINE_TARGETS);
    this.#drops = new MineDropTracker(bot, request, this.#dropBlacklist, this.#anticipatedDropBlacklist);
  }

  isSatisfied(): boolean {
    if (!this.request.isSatisfied() || this.#water.kind !== "none") return false;
    const exact = this.request.exactTarget;
    return exact === undefined || this.broken.some((position) => cellKey(position) === cellKey(exact));
  }

  get waterFailure(): string | null {
    return this.#water.kind === "failed" ? this.#water.reason : null;
  }

  mayCastTouching(source: BlockPosition): boolean {
    return !this.#touchingCasts.has(cellKey(source));
  }
  castTouching(sources: readonly BlockPosition[]): void {
    for (const source of sources) this.#touchingCasts.add(cellKey(source));
  }

  beginCast(): void {
    this.#water = { kind: "casting" };
  }
  endCast(): void {
    this.#water = { kind: "none" };
  }

  recoverWater(position: BlockPosition): void {
    this.#water = { kind: "pending", target: { kind: "water", position, excludedStances: new Set() } };
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  excludeWaterStance(target: MineWaterTarget, feet: BlockPosition, reason: string): void {
    this.#water = {
      kind: "pending",
      target: { ...target, excludedStances: new Set([...target.excludedStances, cellKey(feet)]) },
    };
    this.lastReason = `water at ${cellKey(target.position)} was not recovered: ${reason}`;
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  get blacklisted(): number {
    return (
      this.#blockBlacklist.size +
      this.#dropBlacklist.size +
      this.#anticipatedDropBlacklist.size +
      this.#casts.blacklisted
    );
  }

  get exploring(): boolean {
    return this.#targets.length === 0 && this.#branchGoal !== null && this.#branchFailure === null;
  }

  get explorationFailure(): string | null {
    return this.#branchFailure;
  }

  failExploration(reason: string): void {
    this.#branchFailure = reason;
    this.lastReason = reason;
  }

  excludeBlockStance(target: MineBlockTarget, feet: BlockPosition): void {
    this.#blockStances.set(cellKey(target.position), new Set([...target.excludedStances, cellKey(feet)]));
    this.lastReason = `the target at ${cellKey(target.position)} is occluded from ${cellKey(feet)}`;
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  excludeCastStance(target: MinePoolTarget, feet: BlockPosition, reason: string): void {
    this.#casts.excludeStance(target, feet);
    this.lastReason = reason;
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  blacklist(target: MineTarget, reason?: string): void {
    switch (target.kind) {
      case "water":
        this.#water = {
          kind: "failed",
          reason: `water at ${cellKey(target.position)} could not be recovered: ${reason ?? "unreachable"}`,
        };
        this.lastReason = this.#water.reason;
        this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
        return;
      case "block":
        this.#blockBlacklist.add(cellKey(target.position));
        break;
      case "drop":
        this.#dropBlacklist.add(target.entityId);
        break;
      case "anticipated_drop":
        this.#anticipatedDropBlacklist.add(cellKey(target.position));
        break;
      case "settling_drop":
        this.#dropBlacklist.add(target.entityId);
        break;
      case "pool":
        this.#casts.blacklist(target);
        break;
    }
    if (reason !== undefined) this.lastReason = reason;
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  blacklistAt(position: BlockPosition, reason: string): boolean {
    const target = this.#targets.find(
      (candidate) => candidate.kind === "block" && cellKey(candidate.position) === cellKey(position),
    );
    if (!target) return false;
    this.blacklist(target, reason);
    return true;
  }

  blacklistClosest(position: { readonly x: number; readonly y: number; readonly z: number }, reason: string): boolean {
    const candidates = this.#targets.length > 0 ? this.#targets : this.refresh();
    const target = candidates.reduce<MineTarget | null>((closest, candidate) => {
      if (closest === null) return candidate;
      const candidateDistance = asVec3(candidate.position).distanceSquared(
        new Vec3(position.x, position.y, position.z),
      );
      const closestDistance = asVec3(closest.position).distanceSquared(new Vec3(position.x, position.y, position.z));
      return candidateDistance < closestDistance ? candidate : closest;
    }, null);
    if (target === null) return false;
    this.blacklist(target, reason);
    return true;
  }

  refresh(): readonly MineTarget[] {
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
    return this.targets();
  }

  targets(now = this.#now()): readonly MineTarget[] {
    if (now - this.#refreshedAtMs < GOAL_UPDATE_MS) return this.#targets;

    for (const position of this.#knownBlocks) {
      const block = this.bot.blockAt(asVec3(position));
      if (block === null || this.request.matches(block)) continue;
      this.broken.push(position);
      this.request.onBroken?.(position);
      this.#drops.noteBreak(position, now);
    }

    const scanResult = scan(this.bot, this.request, {
      blockCells: this.#blockBlacklist,
      blockStances: this.#blockStances,
      dropEntities: this.#dropBlacklist,
    });
    const found = [...scanResult.targets];
    this.rejections = scanResult.rejections;
    const tracked = this.#drops.update(found);
    for (const target of tracked) {
      if (target.kind !== "drop" || !this.#drops.pickupStalled(target.entityId, now)) continue;
      const entity = this.bot.entities[target.entityId];
      const name = (entity === undefined ? null : droppedItemName(entity)) ?? "item";
      this.blacklist(
        target,
        `the ${name} drop at ${cellKey(target.position)} was not picked up after ${DROP_PICKUP_TIMEOUT_MS / 1000} s in reach, so the inventory cannot take it`,
      );
    }
    this.#targets = tracked.filter((target) => {
      if (target.kind === "block") return !this.#blockBlacklist.has(cellKey(target.position));
      if (target.kind === "drop" || target.kind === "settling_drop") return !this.#dropBlacklist.has(target.entityId);
      return !this.#anticipatedDropBlacklist.has(cellKey(target.position));
    });
    this.#knownBlocks = this.#targets.filter((target) => target.kind === "block").map((target) => target.position);
    if (this.#targets.length === 0) this.#targets = this.#casts.scan();
    this.deferredBlocks = [];
    if (this.#targets.some(isDropTarget)) {
      this.deferredBlocks = this.#targets.filter((target) => target.kind === "block");
      this.#targets = this.#targets.filter(isDropTarget);
    }
    if (this.#water.kind === "pending") {
      if (carriesWaterBucket(this.bot)) this.#water = { kind: "none" };
      else if (!isLiquidSource(this.bot, this.bot.blockAt(asVec3(this.#water.target.position)), "water")) {
        this.blacklist(this.#water.target, "the poured source is no longer observed there");
      }
    }
    if (this.#water.kind !== "none") this.deferredBlocks = [];
    if (this.#water.kind === "pending") this.#targets = [this.#water.target];
    if (this.#water.kind === "failed") this.#targets = [];
    const routable = this.#targets.filter((target) => !isPendingDrop(target));
    this.#goal =
      this.#targets.length === 0
        ? null
        : routable.length === 0
          ? AWAIT_PENDING_DROPS
          : anyGoal(routable.map((target) => coalesce(this.bot, target, this.request.movements)));
    if (this.#targets.length === 0 && this.rejections.size === 0 && this.request.explore && this.#branchGoal === null) {
      const feet = this.bot.entity.position.floored();
      this.#branchGoal = branchMiningGoal({ x: feet.x, y: feet.y, z: feet.z });
    }
    this.#refreshedAtMs = this.#now();
    this.announce();
    return this.#targets;
  }

  private announce(): void {
    if (!this.request.onTargets) return;
    const identity = this.#targets.map(targetIdentity).join("|");
    if (identity === this.#announced) return;
    this.#announced = identity;
    this.request.onTargets(this.#targets);
  }

  closestTarget(position: { readonly x: number; readonly y: number; readonly z: number }): MineTarget | null {
    const origin = new Vec3(position.x, position.y, position.z);
    const candidates = this.#targets.length > 0 ? this.#targets : this.targets();
    return candidates.reduce<MineTarget | null>((closest, candidate) => {
      if (closest === null) return candidate;
      return asVec3(candidate.position).distanceSquared(origin) < asVec3(closest.position).distanceSquared(origin)
        ? candidate
        : closest;
    }, null);
  }

  goal(): Goal {
    return {
      resolve: (observation) => {
        const targets = this.targets();
        if (targets.length > 0 && this.#goal !== null) return this.#goal.resolve(observation);
        if (this.waterFailure === null && this.#branchGoal !== null) return this.#branchGoal.resolve(observation);
        return { kind: "invalid", observation: "No mineable target remains in range." } as const;
      },
    };
  }
}

async function waitForProcessTick(bot: Bot, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await bot.waitForTicks(1);
  signal?.throwIfAborted();
}

const MINED_CELL_FLOOD_TICKS = 10;

async function letMinedCellsFlood(bot: Bot, targeting: MineTargeting, signal?: AbortSignal): Promise<void> {
  const opening = () =>
    targeting.broken.some((position) => {
      const cell = asVec3(position);
      if (!isAir(bot.blockAt(cell))) return false;
      return (
        bot.blockAt(cell.offset(0, 1, 0))?.name === "water" ||
        HORIZONTAL.some((offset) => isLiquidSource(bot, bot.blockAt(cell.plus(offset)), "water"))
      );
    });
  for (let tick = 0; tick < MINED_CELL_FLOOD_TICKS && opening(); tick += 1) await waitForProcessTick(bot, signal);
}

export async function mine(bot: Bot, request: MineRequest): Promise<MineResult> {
  const targeting = new MineTargeting(bot, request);
  const drive = request.route;

  let fruitlessStops = 0;
  const settle = (status: MineResult["status"]): MineResult => ({
    status: targeting.isSatisfied() ? "satisfied" : status,
    broken: targeting.broken,
    reason: targeting.lastReason,
  });

  while (!targeting.isSatisfied()) {
    request.signal?.throwIfAborted();
    if (request.stopSignal?.aborted) {
      targeting.lastReason = String(request.stopSignal.reason);
      return settle("stopped");
    }
    if (targeting.broken.length >= request.maximumBreaks) return settle("exhausted");

    const targets = targeting.targets();
    if (targeting.waterFailure !== null) return settle("unreachable");
    if (targets.length === 0) {
      if (targeting.rejections.size > 0) {
        targeting.lastReason = rejectionSummary(targeting.rejections);
        return settle("unreachable");
      }
      if (targeting.explorationFailure !== null) return settle("stopped");
      if (!targeting.exploring) return settle(targeting.blacklisted > 0 ? "unreachable" : "no_targets");
    }

    if (await recoverWaterInReach(bot, request, targeting, request.signal)) continue;
    if (bot.blockAt(bot.entity.position.offset(0, 1.62, 0))?.name !== "water" &&
      await sealAndBreakInReach(bot, request, targeting, request.signal)) continue;
    if (await castInReach(bot, request, targeting, request.signal)) continue;
    if (await breakBesideDrops(bot, request, targeting, request.signal)) continue;

    if (targets.length > 0 && targets.every(isPendingDrop)) {
      await waitForProcessTick(bot, request.signal);
      continue;
    }

    const routedTargets = targets.map(targetIdentity).join("|");
    const workBefore = `${targeting.broken.length}:${request.observedInventoryGain()}`;
    const route = await runRoute(bot, request, targeting, drive);
    if (targeting.isSatisfied()) break;
    if (route.status === "stopped") {
      const currentTargets = targeting.refresh();
      if (currentTargets.map(targetIdentity).join("|") !== routedTargets) continue;
      if (`${targeting.broken.length}:${request.observedInventoryGain()}` !== workBefore) {
        fruitlessStops = 0;
        continue;
      }
      fruitlessStops += 1;
      if (fruitlessStops >= MAX_FRUITLESS_STOPS) {
        targeting.lastReason = `${MAX_FRUITLESS_STOPS} routes in a row stopped without breaking or gaining anything; the last: ${route.reason}`;
        return settle("stopped");
      }
      const blamed = route.failedBreak !== undefined && targeting.blacklistAt(route.failedBreak, route.reason);
      if (!blamed && !targeting.blacklistClosest(bot.entity.position, route.reason)) return settle("stopped");
    } else {
      const current = targeting.refresh();
      const idle =
        `${targeting.broken.length}:${request.observedInventoryGain()}` === workBefore &&
        current.map(targetIdentity).join("|") === routedTargets &&
        current.length > 0;
      if (idle) {
        const reason = "arrived, and nothing there could be broken";
        const feet = cellKey(bot.entity.position.floored());
        const served = current.find((target) =>
          target.kind === "block" && workingCells(bot, target, request.movements).some((cell) => cellKey(cell) === feet));
        const blamed = served !== undefined && targeting.blacklistAt(served.position, reason);
        if (!blamed && !targeting.blacklistClosest(bot.entity.position, reason)) return settle("stopped");
      }
    }
  }

  return settle("satisfied");
}

async function runRoute(
  bot: Bot,
  request: MineRequest,
  targeting: MineTargeting,
  drive: Navigate,
): Promise<NavigationResult> {
  await letMinedCellsFlood(bot, targeting, request.signal);
  const enough = new AbortController();
  const poll = setInterval(() => {
    if (targeting.isSatisfied()) enough.abort("the requested quantity is in the inventory");
  }, 100);
  try {
    return await drive({
      movements: request.movements,
      goal: targeting.goal(),
      onArrival: async ({ signal }) => {
        if (targeting.isSatisfied() || targeting.broken.length >= request.maximumBreaks) return { kind: "completed" };

        const targets = targeting.refresh();
        if (targeting.isSatisfied() || targets.length === 0 || targeting.broken.length >= request.maximumBreaks)
          return { kind: "completed" };

        const feet = bot.entity.position.floored();
        for (const target of targets) {
          if (target.kind !== "drop") continue;
          const entity = bot.entities[target.entityId];
          if (!entity?.position) continue;
          const item = { position: entity.position, width: entity.width ?? 0.25, height: entity.height ?? 0.25 };
          if (withinItemPickupReach(bot.entity.position, item, PICKUP_OVERLAP_MARGIN) || !stanceReachesItem(feet, item))
            continue;
          await stepIntoPickupReach(bot, target.entityId, signal);
          break;
        }

        const acted =
          (await recoverWaterInReach(bot, request, targeting, signal)) ||
          (await sealAndBreakInReach(bot, request, targeting, signal)) ||
          (await castInReach(bot, request, targeting, signal)) ||
          (await breakBesideDrops(bot, request, targeting, signal));
        if (!acted) {
          if (bot.entity.onGround || Reflect.get(bot.entity, "isInWater") === true) {
            const feet = bot.entity.position.floored();
            for (const target of targets) {
              if (
                target.kind === "block" &&
                !target.routeMayBreak &&
                workingCells(bot, target, request.movements).some((cell) => cellKey(cell) === cellKey(feet)) &&
                !targetInSight(bot, bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0), target.position)
              ) {
                targeting.excludeBlockStance(target, feet);
              }
            }
          }
          await waitForProcessTick(bot, signal);
        }

        if (targeting.isSatisfied() || targeting.broken.length >= request.maximumBreaks) return { kind: "completed" };
        await letMinedCellsFlood(bot, targeting, signal);
        return { kind: "continue" };
      },
      onCalculationFailure: async ({ failure, observation, signal }) => {
        const failedTarget = targeting.closestTarget(observation.position);
        if (failedTarget === null) {
          targeting.failExploration(describeCalculationFailure(failure));
          return { kind: "completed" };
        }
        if (failedTarget.kind === "drop" && targeting.dropInFlight(failedTarget.entityId)) {
          do {
            await waitForProcessTick(bot, signal);
          } while (targeting.dropInFlight(failedTarget.entityId) && !targeting.isSatisfied());
          targeting.refresh();
          return targeting.isSatisfied() ? { kind: "completed" } : { kind: "continue" };
        }
        if (failedTarget.kind === "anticipated_drop" || failedTarget.kind === "settling_drop") {
          const failedDrop = targetIdentity(failedTarget);
          for (;;) {
            await waitForProcessTick(bot, signal);
            const waitingTargets = targeting.refresh();
            if (targeting.isSatisfied() || waitingTargets.length === 0) return { kind: "completed" };
            const failedDropStillExists = waitingTargets.some((target) => targetIdentity(target) === failedDrop);
            if (!failedDropStillExists) return { kind: "continue" };
          }
        }
        const blacklisted = targeting.blacklistClosest(observation.position, describeCalculationFailure(failure));
        if (!blacklisted) return { kind: "completed" };

        const targets = targeting.refresh();
        return targets.length === 0 ? { kind: "completed" } : { kind: "continue" };
      },
      signal: request.signal,
      stopSignal: request.stopSignal
        ? AbortSignal.any([enough.signal, request.stopSignal])
        : enough.signal,
    });
  } finally {
    clearInterval(poll);
  }
}
