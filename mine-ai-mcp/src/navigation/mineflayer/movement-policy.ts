import { bucketAvailable } from "./water-landing.js";
import { readNavigationPolicy } from "./navigation-policy.js";
import type { Bot } from "mineflayer";
import { occupiedCell } from "../../world/procedures/placement.js";
import { enchantmentsOf } from "../../world/enchantments.js";
import { type BreakEvaluation, type MovementPolicy, type PolicyDecision, type ToolSelection, BREAK_OPENS_INTO_LIQUID, createMovementPolicy, type ScaffoldSelection } from "../movements/policy.js";
import { TRAIT_DAMAGING, TRAIT_LAVA } from "../world/block-geometry.js";
import type { DiveAdmission } from "../world/swimming.js";
import {
  packKey,
  type BlockObservation,
  type BlockPosition,
  type LoadedBlock,
  type WorldView,
} from "../world/world.js";
import { observeMineflayerBlock } from "./world.js";
import { blockClass } from "../../world/block-class.js";

export function scaffoldBlockNames(bot: Bot): readonly string[] {
  return readNavigationPolicy(bot).scaffold_blocks;
}

export function isSafeScaffoldBlock(bot: Pick<Bot, "registry">, name: string): boolean {
  const block = bot.registry.blocksByName[name];
  if (!block) return false;
  const { geometry, traits } = observeMineflayerBlock(blockClass(bot).fromStateId(block.defaultState, 0));
  return geometry.fullCube && geometry.safeSupport && !traits.interactive && !traits.falling && traits.liquid === null;
}

export function preferredScaffoldItem(bot: Bot, protectedNames: ReadonlySet<string> = new Set()) {
  const carried = bot.inventory.items();
  for (const name of scaffoldBlockNames(bot)) {
    if (protectedNames.has(name)) continue;
    const item = carried.find((candidate) => candidate.name === name);
    if (item && isSafeScaffoldBlock(bot, name)) return item;
  }
  return null;
}
const ROUTE_PROTECTED_CROPS = [
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
  "attached_melon_stem",
  "attached_pumpkin_stem",
  "torchflower_crop",
  "pitcher_crop",
  "sweet_berry_bush",
  "nether_wart",
  "cocoa",
] as const;
const AVOID_BLOCKS = ["fire", "soul_fire", "cobweb", "lava", "bubble_column"] as const;

type WorldBlock = NonNullable<ReturnType<Bot["blockAt"]>>;
type InventoryItem = ReturnType<Bot["inventory"]["items"]>[number];

export interface MineflayerMovementPolicyOptions {
  readonly protectedBlockNames?: readonly string[];
  readonly protectedScaffoldNames?: readonly string[];
  readonly scaffolding?: boolean;
  readonly placementPenalty?: number;
  readonly allowDigging?: boolean;
  readonly maximumDrop?: number;
  readonly allowParkour?: boolean;
  readonly isRequestedBreak?: (
    block: Extract<BlockObservation, { kind: "loaded" }>,
    position: BlockPosition,
  ) => boolean;
  readonly requestedCropStateIds?: ReadonlySet<number>;
  readonly isRequestedCropBreak?: (
    block: Extract<BlockObservation, { kind: "loaded" }>,
    position: BlockPosition,
  ) => boolean;
  readonly allowSprinting?: boolean;
  readonly requireHarvestTool?: boolean;
  readonly breakPenalty?: number;
  readonly protectedCells?: ReadonlySet<number>;
  readonly dive?: DiveAdmission;
}

function liquidAt(world: WorldView, x: number, y: number, z: number): "source" | "flowing" | null {
  const block = world.blockAt(x, y, z);
  if (block.kind !== "loaded" || block.traits.liquid === null) return null;
  return block.traits.liquidSource ? "source" : "flowing";
}

function opensIntoLiquid(world: WorldView, x: number, y: number, z: number): boolean {
  const above = world.blockAt(x, y + 1, z);
  if (above.kind === "loaded" && above.traits.liquid !== null) return true;

  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    if (above.kind === "loaded" && above.traits.empty && liquidAt(world, x + dx, y + 1, z + dz)) return true;
    const adjacent = liquidAt(world, x + dx, y, z + dz);
    if (adjacent === null) continue;
    if (adjacent === "source") return true;
    if (liquidAt(world, x + dx, y - 1, z + dz) === null) return true;
  }
  return false;
}

export function dryGroundedDigTime(bot: Bot, block: WorldBlock, item: InventoryItem | null): number {
  return block.digTime(
    item?.type ?? null,
    bot.game.gameMode === "creative",
    false,
    false,
    enchantmentsOf(bot, item),
    Object.values(bot.entity.effects ?? {}),
  );
}

export function selectHarvestTool(bot: Bot, block: WorldBlock): InventoryItem | null {
  let best: InventoryItem | null = null;
  let fastest = dryGroundedDigTime(bot, block, null);
  for (const item of bot.inventory.items()) {
    const milliseconds = dryGroundedDigTime(bot, block, item);
    if (milliseconds >= fastest) continue;
    fastest = milliseconds;
    best = item;
  }
  return best;
}

function toolSelection(bot: Bot, block: WorldBlock, tool: InventoryItem | null): ToolSelection {
  return {
    itemType: tool?.type ?? null,
    expectedTicks: Math.max(1, dryGroundedDigTime(bot, block, tool) / 50),
  };
}

interface BreakPlan {
  readonly blockType: number;
  readonly harvestable: boolean;
  readonly requiresExplicitRemoval: boolean;
  readonly tool: ToolSelection;
}

const breakPlans = new WeakMap<Bot, BreakPlans>();

interface BreakPlans {
  readonly known: Map<number, BreakPlan>;
  version: number;
}

interface BreakPlanner {
  plan(stateId: number): BreakPlan;
  readonly version: number;
}

function breakPlanner(bot: Bot): BreakPlanner {
  const Block = blockClass(bot);
  let plans = breakPlans.get(bot);
  if (!plans) {
    const cache: BreakPlans = { known: new Map<number, BreakPlan>(), version: 0 };
    const forget = () => {
      cache.known.clear();
      cache.version += 1;
    };
    const forgetOwnEffect = (entity: { id: number }) => {
      if (entity.id === bot.entity.id) forget();
    };
    bot.inventory.on("updateSlot", forget);
    bot.on("entityEffect", forgetOwnEffect);
    bot.on("entityEffectEnd", forgetOwnEffect);
    breakPlans.set(bot, cache);
    plans = cache;
  }
  const cache = plans;
  return {
    plan(stateId) {
      let plan = cache.known.get(stateId);
      if (!plan) {
        const block = Block.fromStateId(stateId, 0);
        const tool = selectHarvestTool(bot, block);
        plan = {
          blockType: block.type,
          requiresExplicitRemoval: block.name === "spawner",
          harvestable: block.canHarvest(tool?.type ?? null),
          tool: toolSelection(bot, block, tool),
        };
        cache.known.set(stateId, plan);
      }
      return plan;
    },
    get version() {
      return cache.version;
    },
  };
}

class StateTable<T> {
  readonly #blocks: (LoadedBlock | undefined)[];
  readonly #answers: (T | undefined)[];

  constructor(states: number) {
    this.#blocks = new Array<LoadedBlock | undefined>(states).fill(undefined);
    this.#answers = new Array<T | undefined>(states).fill(undefined);
  }

  lookup(block: LoadedBlock): T | undefined {
    return this.#blocks[block.stateId] === block ? this.#answers[block.stateId] : undefined;
  }

  remember(block: LoadedBlock, answer: T): T {
    this.#blocks[block.stateId] = block;
    this.#answers[block.stateId] = answer;
    return answer;
  }

  clear(): void {
    this.#blocks.fill(undefined);
    this.#answers.fill(undefined);
  }
}

function stateCount(registry: Bot["registry"]): number {
  let highest = 0;
  for (const block of registry.blocksArray) if (block.maxStateId > highest) highest = block.maxStateId;
  return highest + 1;
}

function scaffoldSelection(bot: Bot, protectedNames: ReadonlySet<string>, enabled: boolean): ScaffoldSelection | null {
  if (!enabled) return null;
  const item = preferredScaffoldItem(bot, protectedNames);
  if (!item) return null;
  const block = bot.registry.blocksByName[item.name]!;
  if (!block.states?.some((state) => state.name === "axis"))
    return { itemType: item.type, stateId: block.defaultState };
  const Block = blockClass(bot);
  const stateFor = (axis: string) => Block.fromProperties(block.id, { axis }, 0).stateId;
  return {
    itemType: item.type,
    stateId: block.defaultState,
    stateIdByAxis: { x: stateFor("x"), y: stateFor("y"), z: stateFor("z") },
  };
}

export const TERRAIN_BREAK_PENALTY = 25;

export const DEFAULT_MAXIMUM_DROP = 3;

export const MAXIMUM_BUCKET_DROP = 80;

const ALLOWED_STEP: PolicyDecision = { kind: "allowed" };
const AVOIDED_STEP: PolicyDecision = { kind: "prohibited", reason: "movement policy avoids this block" };
const OPENS_INTO_LIQUID: PolicyDecision = {
  kind: "prohibited",
  cause: "opens_into_liquid",
  reason: BREAK_OPENS_INTO_LIQUID,
};
const AVOIDED_BITS = TRAIT_DAMAGING | TRAIT_LAVA;
const LAVA_FLOWS_IN: PolicyDecision = {
  kind: "prohibited",
  reason: "lava beside this cell can flow into it on its next update",
};
const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

export function createMineflayerMovementPolicy(
  bot: Bot,
  options: MineflayerMovementPolicyOptions = {},
): MovementPolicy {
  const allowParkour = options.allowParkour ?? true;
  const protectedCropIds = new Set(
    ROUTE_PROTECTED_CROPS.flatMap((name) => {
      const block = bot.registry.blocksByName[name];
      return block ? [block.id] : [];
    }),
  );
  const protectedBlockIds = new Set(
    (options.protectedBlockNames ?? []).flatMap((name) => {
      const block = bot.registry.blocksByName[name];
      return block ? [block.id] : [];
    }),
  );
  const states = stateCount(bot.registry);
  const avoidedStates = new Uint8Array(states);
  for (const name of AVOID_BLOCKS) {
    const block = bot.registry.blocksByName[name];
    if (!block) continue;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) avoidedStates[stateId] = 1;
  }
  const scaffolding = options.scaffolding ?? true;
  const protectedScaffolds = new Set(options.protectedScaffoldNames ?? []);
  const planner = breakPlanner(bot);
  const unavailable = (reason: string): BreakEvaluation => ({
    decision: { kind: "prohibited", reason },
    tool: { itemType: null, expectedTicks: 20 },
  });
  const unloaded = unavailable("movement policy cannot break an unloaded block");
  const prohibited = unavailable("movement policy prohibits breaking this block");
  const unharvestable = unavailable("no carried tool can harvest this block");
  const terrainBreak: PolicyDecision = {
    kind: "penalized",
    reason: "prefer a route that preserves terrain",
    cost: options.breakPenalty ?? TERRAIN_BREAK_PENALTY,
  };
  const needsRequest = (observation: LoadedBlock, plan: BreakPlan) =>
    plan.requiresExplicitRemoval || observation.traits.interactive || observation.traits.openable;

  const breakByState = new StateTable<BreakEvaluation>(states);
  let breakTableVersion = planner.version;
  const stateBreak = (observation: LoadedBlock): BreakEvaluation => {
    if (planner.version !== breakTableVersion) {
      breakByState.clear();
      breakTableVersion = planner.version;
    }
    const known = breakByState.lookup(observation);
    if (known !== undefined) return known;
    const plan = planner.plan(observation.stateId);
    if (
      !observation.traits.safeToBreak ||
      (needsRequest(observation, plan) && !options.isRequestedBreak) ||
      (protectedCropIds.has(plan.blockType) &&
        (!options.requestedCropStateIds?.has(observation.stateId) || !options.isRequestedCropBreak)) ||
      protectedBlockIds.has(plan.blockType)
    ) {
      return breakByState.remember(observation, prohibited);
    }
    if (options.requireHarvestTool && !plan.harvestable) return breakByState.remember(observation, unharvestable);
    return breakByState.remember(observation, { decision: terrainBreak, tool: plan.tool });
  };

  const refusedAtCell = (observation: LoadedBlock, position: BlockPosition): boolean =>
    (protectedCropIds.has(planner.plan(observation.stateId).blockType) &&
      !options.isRequestedCropBreak?.(observation, position)) ||
    (options.isRequestedBreak !== undefined &&
      needsRequest(observation, planner.plan(observation.stateId)) &&
      !options.isRequestedBreak(observation, position)) ||
    (options.protectedCells?.has(packKey(position.x, position.y, position.z)) ?? false);

  const avoids = (observation: BlockObservation): boolean =>
    (observation.bits & AVOIDED_BITS) !== 0 ||
    (observation.kind === "loaded" && avoidedStates[observation.stateId] === 1);

  const lavaState = bot.registry.blocksByName.lava!.minStateId;
  const lavaFlowsInto = (world: WorldView, x: number, y: number, z: number): boolean => {
    const decay = bot.game.dimension === "the_nether" ? 1 : 2;
    for (const [dx, dz] of SIDES) {
      const beside = world.blockAt(x + dx, y, z + dz);
      if ((beside.bits & TRAIT_LAVA) === 0 || beside.kind !== "loaded") continue;
      const level = beside.stateId - lavaState;
      if (level > 0 && level < 8 && level + decay >= 8) continue;
      const below = world.blockAt(x + dx, y - 1, z + dz);
      if (below.kind === "loaded") {
        if (below.traits.liquid === "lava" ? level !== 0 : below.traits.empty && below.traits.liquid === null) continue;
      }
      return true;
    }
    return false;
  };

  const policy = createMovementPolicy({
    ...(options.dive && { dive: options.dive }),
    allowDigging: options.allowDigging ?? true,
    allowPlacing: scaffolding,
    allowParkour,
    allowSprinting: options.allowSprinting ?? true,
    maximumDrop: options.maximumDrop ?? DEFAULT_MAXIMUM_DROP,
    placementPenalty: options.placementPenalty ?? 20,
    priceBreak: (observation) => (observation.kind === "unloaded" ? unloaded : stateBreak(observation)),
    confirmBreak: (observation, position, world) => {
      if (observation.kind === "unloaded") return unloaded.decision;
      if (refusedAtCell(observation, position)) return prohibited.decision;
      return opensIntoLiquid(world, position.x, position.y, position.z) ? OPENS_INTO_LIQUID : ALLOWED_STEP;
    },
    evaluateBreak: (observation, position, world) => {
      if (observation.kind === "unloaded") return unloaded;
      const verdict = stateBreak(observation);
      if (verdict === prohibited) return verdict;
      if (refusedAtCell(observation, position)) return prohibited;
      if (verdict === unharvestable) return verdict;
      if (opensIntoLiquid(world, position.x, position.y, position.z)) {
        return { decision: OPENS_INTO_LIQUID, tool: verdict.tool };
      }
      return verdict;
    },
    decidePlace: (x, y, z) => {
      const reason = occupiedCell(bot, { x, y, z }, bot.entity.id);
      return reason ? { kind: "prohibited", reason } : ALLOWED_STEP;
    },
    decideStep: (x, y, z, world) => {
      for (let dy = 0; dy >= -1; dy -= 1) {
        const observation = world.blockAt(x, y + dy, z);
        if (avoids(observation)) return AVOIDED_STEP;
      }
      for (let dy = 0; dy <= 1; dy += 1) if (lavaFlowsInto(world, x, y + dy, z)) return LAVA_FLOWS_IN;
      return ALLOWED_STEP;
    },
  });
  return Object.freeze({
    ...policy,
    get maximumBucketDrop() {
      return readNavigationPolicy(bot).bucket_drops && bucketAvailable(bot) ? MAXIMUM_BUCKET_DROP : 0;
    },
    get scaffold() {
      return scaffoldSelection(bot, protectedScaffolds, scaffolding);
    },
  });
}
