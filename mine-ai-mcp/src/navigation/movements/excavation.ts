import { type BlockRaycaster, STANDING_EYE_HEIGHT, visibleBlockAim } from "../../world/block-visibility.js";
import { NO_OBSTACLE, obstaclesOf, worldViewRaycaster } from "../world/line-of-sight.js";
import { hasUnstableFallingSupport, navigationFeet } from "../world/block-geometry.js";
import type { BlockPosition, CollisionBox, LoadedBlock, Position3, WorldView } from "../world/world.js";
import { blockKey, blockLabel, packKey } from "../world/world.js";
import type { BreakEvaluation, DigContext, MovementPolicy } from "./policy.js";

export const DIG_REACH = 5.1;

export interface Dig {
  readonly position: BlockPosition;
  readonly stateId: number;
  readonly toolType: number | null;
  readonly expectedTicks: number;
  readonly penalty: number;
  readonly brings: readonly BlockPosition[];
}

export type Excavation =
  | {
      readonly kind: "prepared";
      readonly digs: readonly Dig[];
      readonly breakTicks: number;
      readonly breakPenalty: number;
    }
  | { readonly kind: "unavailable"; readonly reason: string };

type PricedExcavation =
  | { readonly kind: "priced"; readonly digs: readonly Dig[] }
  | { readonly kind: "unavailable"; readonly reason: string };

const unavailable = (reason: string): PricedExcavation => ({ kind: "unavailable", reason });

export function priceExcavation(options: {
  readonly world: WorldView;
  readonly policy: MovementPolicy;
  readonly position: BlockPosition;
  readonly digContext: DigContext;
}): PricedExcavation {
  const { world, policy, position, digContext } = options;
  const target = world.blockAt(position.x, position.y, position.z);
  if (target.kind === "unloaded") return unavailable("The block is not loaded.");
  if (target.traits.empty && !target.traits.safeToBreak) return { kind: "priced", digs: [] };
  if (!policy.allowDigging) return unavailable("Digging is disabled.");
  let top = position.y;
  for (;;) {
    const block = world.blockAt(position.x, top + 1, position.z);
    if (block.kind === "unloaded") return unavailable("The column above the target is not loaded.");
    if (!block.traits.falling) break;
    top += 1;
  }
  const digs: Dig[] = [];
  for (let y = top; y >= position.y; y -= 1) {
    const at = y === position.y ? position : { x: position.x, y, z: position.z };
    const block = y === position.y ? target : (world.blockAt(at.x, at.y, at.z) as LoadedBlock);
    const evaluation = policy.evaluateBreak(block, at, world);
    if (evaluation.decision.kind === "prohibited") return unavailable(evaluation.decision.reason);
    digs.push(digOf(policy, block, at, evaluation, digContext));
  }
  return { kind: "priced", digs };
}

function digOf(
  policy: MovementPolicy,
  block: LoadedBlock,
  position: BlockPosition,
  evaluation: BreakEvaluation,
  digContext: DigContext,
): Dig {
  return {
    position,
    stateId: block.stateId,
    toolType: evaluation.tool.itemType,
    expectedTicks: policy.digTimeEstimator.estimate(block, evaluation.tool, digContext),
    penalty: evaluation.decision.kind === "penalized" ? evaluation.decision.cost : 0,
    brings: NO_BRINGS,
  };
}

const NO_BRINGS: readonly BlockPosition[] = Object.freeze([]);

export function releasesLava(blockAt: WorldView["blockAt"], x: number, y: number, z: number): boolean {
  for (const lateral of LATERALS) {
    const neighbour = blockAt(x + lateral.x, y, z + lateral.z);
    if (neighbour.kind === "loaded" && neighbour.traits.liquid === "lava") return true;
  }
  return false;
}

const LATERALS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
] as const;

export function confirmDigs(policy: MovementPolicy, world: WorldView, digs: readonly Dig[]): boolean {
  for (const dig of digs) {
    const block = world.blockAt(dig.position.x, dig.position.y, dig.position.z);
    if (policy.confirmBreak(block, dig.position, world).kind === "prohibited") return false;
  }
  return true;
}

function withinDigReach(position: BlockPosition, standing: Position3): boolean {
  const dx = position.x + 0.5 - standing.x;
  const dy = position.y + 0.5 - (standing.y + 1.65);
  const dz = position.z + 0.5 - standing.z;
  return dx * dx + dy * dy + dz * dz <= DIG_REACH ** 2;
}

export interface StanceSight {
  readonly standing: Position3;
  canSee(dig: Dig, cleared: readonly number[]): boolean;
}

export function stanceSight(blockAt: WorldView["blockAt"], standing: Position3): StanceSight {
  const eye = { x: standing.x, y: standing.y + STANDING_EYE_HEIGHT, z: standing.z };
  const untouched = worldViewRaycaster((x, y, z) => obstaclesOf(blockAt(x, y, z)));
  const seen = new Map<number, boolean>();
  const aims = (rays: BlockRaycaster, dig: Dig): boolean => {
    const { x, y, z } = dig.position;
    return visibleBlockAim(rays, eye, dig.position, DIG_REACH, obstaclesOf(blockAt(x, y, z)) ?? []) !== null;
  };
  const feetX = Math.floor(standing.x);
  const feetY = Math.floor(standing.y);
  const feetZ = Math.floor(standing.z);
  const centred = standing.x - feetX === 0.5 && standing.z - feetZ === 0.5 && standing.y === feetY;
  const seesUntouched = (dig: Dig): boolean => {
    const { x, y, z } = dig.position;
    const target = blockAt(x, y, z);
    if (!centred || target.kind !== "loaded" || !target.geometry.fullCube) return aims(untouched, dig);
    const faces = rayTemplate(x - feetX, y - feetY, z - feetZ);
    if (faces === AMBIGUOUS) return aims(untouched, dig);
    for (const face of faces) {
      let verdict: "clear" | "blocked" | "unsure" = "clear";
      for (let index = 0; index < face.cells.length; index += 3) {
        const cell = blockAt(feetX + face.cells[index]!, feetY + face.cells[index + 1]!, feetZ + face.cells[index + 2]!);
        const obstacles = obstaclesOf(cell);
        if (obstacles === null || (cell.kind === "loaded" && cell.geometry.fullCube)) {
          verdict = "blocked";
          break;
        }
        if (obstacles.length > 0) {
          verdict = "unsure";
          break;
        }
      }
      if (verdict === "clear") return true;
      if (verdict === "unsure") return aims(untouched, dig);
    }
    return false;
  };
  return {
    standing,
    canSee(dig, cleared) {
      if (!withinDigReach(dig.position, standing)) return false;
      const key = blockKey(dig.position);
      let visible = seen.get(key);
      if (visible === undefined) {
        visible = seesUntouched(dig);
        seen.set(key, visible);
      }
      if (visible || cleared.length === 0) return visible;
      const rays = worldViewRaycaster((x, y, z) =>
        cleared.includes(packKey(x, y, z)) ? NO_OBSTACLE : obstaclesOf(blockAt(x, y, z)),
      );
      return aims(rays, dig);
    },
  };
}

interface RayPath {
  readonly cells: readonly number[];
}

const AMBIGUOUS = Symbol("ambiguous");

const rayTemplates = new Map<number, readonly RayPath[] | typeof AMBIGUOUS>();

function rayTemplate(dx: number, dy: number, dz: number): readonly RayPath[] | typeof AMBIGUOUS {
  const key = (dx + 16) * 1024 + (dy + 16) * 32 + (dz + 16);
  let paths = rayTemplates.get(key);
  if (paths === undefined) {
    paths = tracePathsExactly(dx, dy, dz);
    rayTemplates.set(key, paths);
  }
  return paths;
}

const FULL_CUBE: readonly CollisionBox[] = Object.freeze([
  Object.freeze({ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }),
]);

function tracePathsExactly(dx: number, dy: number, dz: number): readonly RayPath[] | typeof AMBIGUOUS {
  const nudge = 1e-7;
  const reference = tracePaths(dx, dy, dz, 0, 0, 0);
  const same = (paths: readonly RayPath[]) =>
    paths.length === reference.length &&
    paths.every((path, index) => {
      const other = reference[index]!.cells;
      return path.cells.length === other.length && path.cells.every((cell, at) => cell === other[at]);
    });
  for (const [ex, ey, ez] of [
    [nudge, 0, 0],
    [0, nudge, 0],
    [0, 0, nudge],
    [-nudge, 0, 0],
    [0, -nudge, 0],
    [0, 0, -nudge],
  ]) {
    if (!same(tracePaths(dx, dy, dz, ex!, ey!, ez!))) return AMBIGUOUS;
  }
  return reference;
}

function tracePaths(dx: number, dy: number, dz: number, ex: number, ey: number, ez: number): readonly RayPath[] {
  const eye = { x: 0.5 + ex, y: STANDING_EYE_HEIGHT + ey, z: 0.5 + ez };
  const paths: RayPath[] = [];
  let crossed: number[] = [];
  const recorder = worldViewRaycaster((x, y, z) => {
    if (x === dx && y === dy && z === dz) return FULL_CUBE;
    crossed.push(x, y, z);
    return NO_OBSTACLE;
  });
  const tracing: BlockRaycaster = {
    raycast(from, direction, range) {
      crossed = [];
      const hit = recorder.raycast(from, direction, range);
      if (hit !== null) {
        const position = "position" in hit ? hit.position : hit;
        if (position.x === dx && position.y === dy && position.z === dz) paths.push({ cells: crossed });
      }
      return null;
    },
  };
  const target = { x: dx, y: dy, z: dz };
  if (visibleBlockAim(tracing, eye, target, DIG_REACH, FULL_CUBE) !== null) {
    paths.push({ cells: [] });
  }
  return paths;
}

const NO_DIGS: readonly Dig[] = Object.freeze([]);
export const NOTHING_TO_CLEAR: Excavation = Object.freeze({
  kind: "prepared",
  digs: NO_DIGS,
  breakTicks: 0,
  breakPenalty: 0,
});

export function prepareExcavationDigs(
  blockAt: WorldView["blockAt"],
  sight: StanceSight,
  candidates: readonly Dig[],
): Excavation {
  if (candidates.length === 0) return NOTHING_TO_CLEAR;
  const feet = navigationFeet(sight.standing, true);
  if (hasUnstableFallingSupport(blockAt, feet.x, feet.y - 1, feet.z)) {
    return {
      kind: "unavailable",
      reason: "The falling-block column beneath the mining stance has no observed stable support.",
    };
  }
  const remaining = uniqueHighestFirst(candidates);
  const digs: Dig[] = [];
  let breakTicks = 0;
  let breakPenalty = 0;

  const { standing } = sight;
  const feetX = Math.floor(standing.x);
  const feetZ = Math.floor(standing.z);
  const cleared: number[] = [];
  while (remaining.length > 0) {
    let index = 0;
    while (index < remaining.length && !sight.canSee(remaining[index]!, cleared)) index += 1;
    const dig = remaining[index];
    if (dig === undefined) {
      const hidden = remaining[0]!.position;
      return {
        kind: "unavailable",
        reason: `The required dig at ${blockLabel(hidden)} cannot be seen within reach from this position.`,
      };
    }
    if (dig.position.x === feetX && dig.position.z === feetZ && dig.position.y < standing.y) {
      const below = blockAt(dig.position.x, dig.position.y - 1, dig.position.z);
      const body = blockAt(feetX, Math.floor(standing.y), feetZ);
      if (below.kind === "loaded" && below.traits.liquid === "water" &&
        (body.kind !== "loaded" || body.traits.liquid !== "water")) {
        return { kind: "unavailable", reason: "The dig would remove the miner's dry footing above water." };
      }
    }
    if (dig.position.x === feetX && dig.position.z === feetZ && dig.position.y > standing.y) {
      const above = blockAt(dig.position.x, dig.position.y + 1, dig.position.z);
      if (
        above.kind === "loaded" &&
        above.traits.falling &&
        !cleared.includes(packKey(dig.position.x, dig.position.y + 1, dig.position.z))
      ) {
        return {
          kind: "unavailable",
          reason: `The dig at ${blockLabel(dig.position)} would drop the falling block above it onto the bot.`,
        };
      }
    }
    remaining.splice(index, 1);
    cleared.push(packKey(dig.position.x, dig.position.y, dig.position.z));
    let brings: BlockPosition[] | null = null;
    let expectedTicks = dig.expectedTicks;
    let penalty = dig.penalty;
    for (let y = dig.position.y + 1; ; y += 1) {
      const aboveIndex = indexOfCell(remaining, dig.position.x, y, dig.position.z);
      if (aboveIndex < 0) break;
      const above = remaining[aboveIndex]!;
      const block = blockAt(above.position.x, above.position.y, above.position.z);
      if (block.kind !== "loaded" || !block.traits.falling) break;
      remaining.splice(aboveIndex, 1);
      cleared.push(packKey(above.position.x, above.position.y, above.position.z));
      (brings ??= []).push(above.position);
      expectedTicks += above.expectedTicks;
      penalty += above.penalty;
    }
    digs.push(brings === null ? dig : { ...dig, expectedTicks, penalty, brings });
    breakTicks += expectedTicks;
    breakPenalty += penalty;
  }
  return { kind: "prepared", digs, breakTicks, breakPenalty };
}

function uniqueHighestFirst(candidates: readonly Dig[]): Dig[] {
  const unique: Dig[] = [];
  for (const dig of candidates) {
    if (indexOfCell(unique, dig.position.x, dig.position.y, dig.position.z) < 0) unique.push(dig);
  }
  if (unique.length > 1) unique.sort((left, right) => right.position.y - left.position.y);
  return unique;
}

function indexOfCell(digs: readonly Dig[], x: number, y: number, z: number): number {
  for (let index = 0; index < digs.length; index += 1) {
    const at = digs[index]!.position;
    if (at.x === x && at.y === y && at.z === z) return index;
  }
  return -1;
}

export function prepareExcavation(options: {
  readonly world: WorldView;
  readonly policy: MovementPolicy;
  readonly position: BlockPosition;
  readonly standing: Position3;
  readonly digContext: DigContext;
}): Excavation {
  const work = priceExcavation(options);
  if (work.kind === "unavailable") return work;
  const blockAt = (x: number, y: number, z: number) => options.world.blockAt(x, y, z);
  return prepareExcavationDigs(blockAt, stanceSight(blockAt, options.standing), work.digs);
}
