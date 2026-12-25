import { waterableLanding } from "../world/water-landing.js";
import {
  isClimbable,
  isDry,
  isFalling,
  isHeadPassable,
  isLiquid,
  isPassable,
  isSafeSupport,
  isSolid,
  isStandableTop,
  isWater,
} from "../world/block-geometry.js";
import { waterOccupancy } from "../world/water.js";
import { admitsBudgetedSwim, admitsDive } from "../world/swimming.js";
import { type CellRole, ExpansionCells, FEET, HEAD, NO_CELL, policyPenalty } from "./expansion-cells.js";
import { type GeneratedMovements, MovementCandidates } from "./movement-candidates.js";
import type { PlanningOverlay } from "./planning-overlay.js";
import {
  type BlockObservation,
  type BlockPosition,
  type LoadedBlock,
  type PlayerState,
  type WorldView,
  SPRINT_FOOD_MINIMUM,
  UNLOADED,
  activationGroupAt,
  packKey,
} from "../world/world.js";
import type { PlannedStep } from "./movement.js";
import type { DigContext, MovementPolicy, ScaffoldSelection } from "./policy.js";

import type { StepField } from "../step-field.js";
import { type StanceSight, priceExcavation, releasesLava, stanceSight } from "./excavation.js";

export type { GeneratedMovements } from "./movement-candidates.js";

export interface PlanningNode {
  readonly feet: BlockPosition;
  readonly remainingScaffolds: number;
  readonly overlayId: string;
}

export interface PlanningState {
  readonly node: PlanningNode;
  readonly overlay: PlanningOverlay;
}

export interface GeneratedMovement {
  readonly to: BlockPosition;
  readonly remainingScaffolds: number;
  readonly cost: number;
  readonly state: PlanningState;
  readonly step: PlannedStep;
}

export interface GenerationContext {
  readonly world: WorldView;
  readonly policy: MovementPolicy;
  readonly player: PlayerState;
  readonly protectedFeet?: ReadonlySet<number>;
  readonly stepField?: StepField | null;
}

export interface MovementGenerationContext extends GenerationContext {
  readonly state: PlanningState;
  readonly digContext: DigContext;
  readonly scaffold: ScaffoldSelection | null;
  readonly view: WorldView;
  readonly cells: ExpansionCells;
  readonly sight: StanceSight;
  readonly feetCell: BlockObservation;
  readonly support: BlockObservation;
  readonly takeoffHead: number;
  readonly ownHead: number;
}

export interface MovementCatalogue {
  generate(state: PlanningState, context: GenerationContext, digContext: DigContext): GeneratedMovements;
}

const CARDINALS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
] as const;
const DIAGONALS = [
  { x: 1, z: 1 },
  { x: 1, z: -1 },
  { x: -1, z: 1 },
  { x: -1, z: -1 },
] as const;

function canSprint(context: MovementGenerationContext): boolean {
  return context.policy.allowSprinting && context.player.food >= SPRINT_FOOD_MINIMUM;
}

function look(context: MovementGenerationContext, x: number, y: number, z: number): BlockObservation {
  return context.cells.look(x, y, z);
}

function sprintLookaheadClear(
  context: MovementGenerationContext,
  x: number,
  y: number,
  z: number,
  dx: number,
  dz: number,
): boolean {
  const intoX = x + dx;
  const intoZ = z + dz;
  for (let dy = 0; dy <= 1; dy += 1) {
    if (look(context, intoX, y + dy, intoZ).kind === "unloaded") return false;
    if (context.cells.stepPenalty(intoX, y + dy, intoZ, context.policy) === null) return false;
  }
  return true;
}

function prepareCell(x: number, y: number, z: number, context: MovementGenerationContext): number {
  return prepare(x, y, z, context, FEET);
}

function prepareHeadCell(x: number, y: number, z: number, context: MovementGenerationContext): number {
  return prepare(x, y, z, context, HEAD);
}

function prepare(x: number, y: number, z: number, context: MovementGenerationContext, role: CellRole): number {
  const cells = context.cells;
  const slot = cells.prepareSlot(x, y, z);
  return cells.prepared(slot, role) ?? evaluateCell(x, y, z, context, role, slot);
}

function canOccupyWater(context: MovementGenerationContext, x: number, y: number, z: number): boolean {
  if (!context.policy.allowSwimming) return false;
  const occupancy = waterOccupancy(context.view.blockAt, x, y, z);
  const { dive } = context.policy;
  if (occupancy === "submerged") return dive !== undefined && (dive.ascent === "goal"
    ? admitsBudgetedSwim({ x, y, z }, dive)
    : admitsDive(context.view.blockAt, { x, y, z }, dive));
  if (occupancy === "unavailable" && dive?.ascent === "goal") return surfaceUnderSolidHead(context, x, y, z);
  return occupancy !== "unavailable";
}

function surfaceUnderSolidHead(context: MovementGenerationContext, x: number, y: number, z: number): boolean {
  const feet = look(context, x, y, z);
  const head = look(context, x, y + 1, z);
  return feet.kind === "loaded" && feet.traits.liquid === "water" && feet.traits.liquidSource &&
    !feet.traits.waterlogged && feet.collisionShapes.length === 0 &&
    head.kind === "loaded" && head.traits.liquid === null && !isHeadPassable(head);
}

function passableAs(
  role: CellRole,
  block: LoadedBlock,
  context: MovementGenerationContext,
  x: number,
  y: number,
  z: number,
) {
  if (isWater(block)) return canOccupyWater(context, x, role === FEET ? y : y - 1, z);
  return role === FEET ? isPassable(block) : isHeadPassable(block);
}

function evaluateCell(
  x: number,
  y: number,
  z: number,
  context: MovementGenerationContext,
  role: CellRole,
  slot: number,
): number {
  const cells = context.cells;
  const block = cells.lookSlot(slot, x, y, z);
  if (block.kind === "unloaded") return cells.refuse(slot, role);
  if (passableAs(role, block, context, x, y, z)) return cells.passable(slot, role, x, y, z, block.stateId);
  if (!cells.clearanceKnown(slot)) settleClearance(x, y, z, block, context, slot);
  return cells.viaClearance(slot, role);
}

function settleClearance(
  x: number,
  y: number,
  z: number,
  block: LoadedBlock,
  context: MovementGenerationContext,
  slot: number,
): void {
  const cells = context.cells;
  const policy = context.policy;
  if (isLiquid(block)) {
    cells.refuseClearance(slot);
    return;
  }
  if (block.traits.openable && policy.allowDoors) {
    cells.settleOpening(slot, x, y, z, block.stateId, activationGroupAt(block, { x, y, z }), 1);
    return;
  }
  if (!policy.allowDigging) {
    cells.refuseClearance(slot);
    return;
  }
  let top = y;
  for (;;) {
    const block = look(context, x, top + 1, z);
    if (!isDry(block)) {
      cells.refuseClearance(slot);
      return;
    }
    if (!isFalling(block)) break;
    top += 1;
  }
  if (top === y) {
    const evaluation = policy.priceBreak(block, x, y, z, context.view);
    if (evaluation.decision.kind === "prohibited") {
      cells.refuseClearance(slot);
      return;
    }
    cells.settleDig(
      slot,
      x,
      y,
      z,
      block.stateId,
      policy.digTimeEstimator.estimate(block, evaluation.tool, context.digContext),
      evaluation.decision.kind === "penalized" ? evaluation.decision.cost : 0,
      evaluation.tool.itemType,
    );
    return;
  }
  if (releasesLava(context.view.blockAt, x, y, z)) {
    cells.refuseClearance(slot);
    return;
  }
  const excavation = priceExcavation({
    world: context.view,
    policy,
    position: { x, y, z },
    digContext: context.digContext,
  });
  if (excavation.kind === "unavailable") {
    cells.refuseClearance(slot);
    return;
  }
  cells.settleColumn(slot, x, y, z, block.stateId, excavation.digs);
}


class Approach {
  dx = 0;
  dz = 0;
  x = 0;
  y = 0;
  z = 0;
  diagonal = false;
  tickScale = 1;
  feet = NO_CELL;
  head = NO_CELL;
  target: BlockObservation = UNLOADED;
  below: BlockObservation = UNLOADED;

  aim(context: MovementGenerationContext, dx: number, dz: number): this {
    const from = context.state.node.feet;
    const x = from.x + dx;
    const y = from.y;
    const z = from.z + dz;
    const diagonal = dx !== 0 && dz !== 0;
    this.dx = dx;
    this.dz = dz;
    this.x = x;
    this.y = y;
    this.z = z;
    this.diagonal = diagonal;
    this.tickScale = diagonal ? Math.SQRT2 : 1;
    this.feet = prepareCell(x, y, z, context);
    this.head = prepareHeadCell(x, y + 1, z, context);
    this.target = look(context, x, y, z);
    this.below = look(context, x, y - 1, z);
    return this;
  }
}

function canPlace(context: MovementGenerationContext): boolean {
  return context.policy.allowPlacing && context.scaffold !== null && context.state.node.remainingScaffolds > 0;
}

function ascend(context: MovementGenerationContext, a: Approach, out: MovementCandidates): void {
  const { x, y, z } = a;
  const from = context.state.node.feet;
  if (
    a.diagonal &&
    !(
      isHeadPassable(look(context, from.x + a.dx, y + 2, from.z)) &&
      isHeadPassable(look(context, from.x, y + 2, from.z + a.dz))
    )
  ) {
    return;
  }
  if (isClimbable(context.feetCell) || isClimbable(context.support)) return;
  const upperFeet = prepareCell(x, y + 1, z, context);
  const upperHead = prepareHeadCell(x, y + 2, z, context);
  const takeoffHead = context.takeoffHead;
  if (upperFeet === NO_CELL || upperHead === NO_CELL || takeoffHead === NO_CELL) return;
  if (isStandableTop(a.target)) {
    out
      .open("step_up", x, y + 1, z)
      .cell(upperFeet)
      .cell(upperHead)
      .cell(takeoffHead)
      .tickScale(a.tickScale)
      .offer();
  }
  if (a.target.kind === "loaded" && a.target.traits.empty && canPlace(context)) {
    out
      .open("step_up", x, y + 1, z)
      .cell(upperFeet)
      .cell(upperHead)
      .cell(takeoffHead)
      .tickScale(a.tickScale);
    if (bridgePlacement(context, x, y, z, out)) out.offer();
  }
}

const LONGEST_CLIMBABLE_COLUMN = 64;

function climbableEndsOnSafeGround(context: MovementGenerationContext, x: number, topY: number, z: number): boolean {
  let y = topY;
  while (topY - y < LONGEST_CLIMBABLE_COLUMN && isClimbable(look(context, x, y, z))) y -= 1;
  for (let drop = 0; drop <= context.policy.maximumDrop; drop += 1) {
    const cell = look(context, x, y - drop, z);
    if (isStandableTop(cell)) return isSafeSupport(cell);
    if (cell.kind !== "loaded" || cell.traits.liquid === "lava" || cell.traits.damaging) return false;
    if (isWater(cell)) return true;
  }
  return false;
}

function traverse(context: MovementGenerationContext, a: Approach, out: MovementCandidates): boolean {
  if (a.feet === NO_CELL || a.head === NO_CELL || !isSafeSupport(a.below)) return false;
  const hangingEntry = isClimbable(a.below);
  if (hangingEntry && !climbableEndsOnSafeGround(context, a.x, a.y - 1, a.z)) return false;
  const kind = isWater(a.target)
    ? "swim"
    : canSprint(context) && !hangingEntry && sprintLookaheadClear(context, a.x, a.y, a.z, a.dx, a.dz)
      ? "sprint"
      : "walk";
  out.open(kind, a.x, a.y, a.z).cell(a.feet).cell(a.head).tickScale(a.tickScale).offer();
  return true;
}

function swim(context: MovementGenerationContext, a: Approach, out: MovementCandidates): boolean {
  if (!context.policy.allowSwimming || a.feet === NO_CELL || a.head === NO_CELL || isSafeSupport(a.below)) return false;
  if (!isWater(a.target)) return false;
  out.open("swim", a.x, a.y, a.z).cell(a.feet).cell(a.head).tickScale(a.tickScale).offer();
  return true;
}

function bridge(context: MovementGenerationContext, a: Approach, out: MovementCandidates): void {
  if (a.feet === NO_CELL || a.head === NO_CELL || isSafeSupport(a.below) || !canPlace(context)) return;
  out.open("walk", a.x, a.y, a.z).cell(a.feet).cell(a.head).tickScale(a.tickScale);
  if (bridgePlacement(context, a.x, a.y - 1, a.z, out)) out.offer();
}

function fall(context: MovementGenerationContext, a: Approach, out: MovementCandidates): void {
  if (a.diagonal || a.feet === NO_CELL || a.head === NO_CELL || isSafeSupport(a.below)) return;
  const from = context.state.node.feet;
  if (context.policy.dive && isWater(look(context, from.x, from.y, from.z))) return;
  const { x, y, z } = a;
  for (let distance = 1; distance <= Math.max(context.policy.maximumDrop, context.policy.maximumBucketDrop ?? 0); distance += 1) {
    const landingY = y - distance;
    const landingFeet = unlessLava(context, prepareCell(x, landingY, z, context), x, landingY, z);
    const landingHead = unlessLava(context, prepareHeadCell(x, landingY + 1, z, context), x, landingY + 1, z);
    const support = look(context, x, landingY - 1, z);
    const landingBlock = look(context, x, landingY, z);
    const safeLanding =
      isSafeSupport(support) &&
      !isClimbable(support) &&
      landingBlock.kind === "loaded" &&
      (!isWater(landingBlock) || landingBlock.traits.liquidSource || canOccupyWater(context, x, landingY, z));
    const ceiling = look(context, x, landingY + 2, z);
    const buried = isFalling(ceiling);
    const bucketDrop = distance > context.policy.maximumDrop;
    if (bucketDrop && (isSolid(landingBlock) || isLiquid(landingBlock))) return;
    if (!buried && landingFeet !== NO_CELL && landingHead !== NO_CELL && safeLanding) {
      if (bucketDrop && !waterableLanding(context.view, { x, y: landingY, z })) return;
      out
        .open(bucketDrop ? "bucket_drop" : "drop", x, landingY, z)
        .cell(a.feet)
        .cell(a.head)
        .cell(landingFeet)
        .cell(landingHead)
        .hazard(distance + (bucketDrop ? 40 : 0))
        .overshoot(a.dx, a.dz)
        .offer();
      return;
    }
    if (landingFeet === NO_CELL) return;
  }
}

function unlessLava(context: MovementGenerationContext, cell: number, x: number, y: number, z: number): number {
  const cells = context.cells;
  if (cell === NO_CELL || !cells.cellDug(cell) || cells.cellColumn(cell) !== null) return cell;
  return releasesLava(context.view.blockAt, x, y, z) ? NO_CELL : cell;
}

function descend(context: MovementGenerationContext, dx: number, dz: number, out: MovementCandidates): void {
  const from = context.state.node.feet;
  const x = from.x + dx;
  const y = from.y - 1;
  const z = from.z + dz;
  if (!isStandableTop(look(context, x, y - 1, z))) return;
  const tread = prepareCell(x, y, z, context);
  const destinationHead = prepareHeadCell(x, y + 1, z, context);
  const transitionHead = prepareHeadCell(x, y + 2, z, context);
  if (tread === NO_CELL || destinationHead === NO_CELL || transitionHead === NO_CELL) return;
  const grid = context.cells;
  if (grid.cellDug(tread) && context.protectedFeet?.has(packKey(x, y + 1, z))) return;
  if (asItStands(grid, tread) && asItStands(grid, destinationHead) && asItStands(grid, transitionHead)) return;
  out.open("drop", x, y, z).cell(tread).cell(destinationHead).cell(transitionHead).overshoot(dx, dz).offer();
}

function asItStands(grid: ExpansionCells, cell: number): boolean {
  return !grid.cellDug(cell) && !grid.cellOpens(cell);
}

function bridgePlacement(
  context: MovementGenerationContext,
  x: number,
  y: number,
  z: number,
  out: MovementCandidates,
): boolean {
  const decision = policyPenalty(context.policy.decidePlace(x, y, z, context.world));
  if (decision === null || !context.scaffold) return false;
  const target = look(context, x, y, z);
  if (target.kind !== "loaded" || target.stateId !== 0) return false;
  out.placing(x, y, z, context.policy.placementPenalty + decision);
  return true;
}

function diagonalClear(context: MovementGenerationContext, dx: number, dz: number): boolean {
  const from = context.state.node.feet;
  for (const [x, z] of [
    [from.x + dx, from.z],
    [from.x, from.z + dz],
  ] as const) {
    if (!isPassable(look(context, x, from.y, z))) return false;
    if (!isHeadPassable(look(context, x, from.y + 1, z))) return false;
    if (context.cells.stepPenalty(x, from.y, z, context.policy) === null) return false;
  }
  return true;
}


const GAP_SPANS = [
  { distance: 2, kind: "jump", sprinting: false, rise: 0 },
  { distance: 3, kind: "sprint_jump", sprinting: true, rise: 0 },
  { distance: 4, kind: "parkour", sprinting: true, rise: 0 },
  { distance: 2, kind: "parkour", sprinting: true, rise: 1 },
  { distance: 3, kind: "parkour", sprinting: true, rise: 1 },
] as const;

function gapJump(
  context: MovementGenerationContext,
  dx: number,
  dz: number,
  distance: number,
  kind: "jump" | "sprint_jump" | "parkour",
  rise: number,
  out: MovementCandidates,
): void {
  const from = context.state.node.feet;
  const x = from.x + dx * distance;
  const y = from.y + rise;
  const z = from.z + dz * distance;
  const feet = prepareCell(x, y, z, context);
  const head = prepareHeadCell(x, y + 1, z, context);
  const takeoffHead = context.takeoffHead;
  const landingSupport = look(context, x, y - 1, z);
  if (feet === NO_CELL || head === NO_CELL || takeoffHead === NO_CELL || !isSafeSupport(landingSupport)) {
    return;
  }
  if (isClimbable(landingSupport)) return;
  if (rise > 0 && prepareHeadCell(x, y + 2, z, context) === NO_CELL) return;
  let crossesGap = false;
  for (let index = 1; index < distance; index += 1) {
    const midX = from.x + dx * index;
    const midZ = from.z + dz * index;
    if (!isPassable(look(context, midX, y, midZ))) return;
    if (!isHeadPassable(look(context, midX, y + 1, midZ))) return;
    if (!isPassable(look(context, midX, y + 2, midZ))) return;
    if (rise === 0 && !isPassable(look(context, midX, from.y + 3, midZ))) return;
    if (!isSolid(look(context, midX, y - 1, midZ))) crossesGap = true;
    if (rise > 0 && !isPassable(look(context, midX, y - 1, midZ))) return;
  }
  if (!crossesGap) return;
  for (const side of [-1, 1]) for (let height = 0; height <= 2; height++) {
    const cell = look(context, from.x + dx - dz * side, from.y + height, from.z + dz + dx * side);
    if (cell.kind === "loaded" && (cell.traits.liquid === "lava" || cell.traits.damaging)) return;
  }
  out
    .open(kind, x, y, z)
    .cell(feet)
    .cell(head)
    .cell(takeoffHead)
    .overshoot(dx, dz)
    .hazard(rise > 0 ? context.policy.movementTicks.step_up : 0)
    .offer();
}

function gapJumps(context: MovementGenerationContext, dx: number, dz: number, out: MovementCandidates): void {
  if (!context.policy.allowParkour) return;
  const from = context.state.node.feet;
  const takeoffSupport = context.support;
  if (!isSolid(takeoffSupport) || takeoffSupport.kind !== "loaded") return;
  if (takeoffSupport.traits.parkourTakeoff === "prohibited") return;
  if (isLiquid(context.feetCell)) return;
  if (isSafeSupport(look(context, from.x + dx, from.y - 1, from.z + dz))) return;
  const sprinting = canSprint(context);
  const shortTakeoff = takeoffSupport.traits.parkourTakeoff === "short";
  for (const span of GAP_SPANS) {
    if (span.sprinting && !sprinting) continue;
    if (shortTakeoff && span.distance > 2) continue;
    gapJump(context, dx, dz, span.distance, span.kind, span.rise, out);
  }
}


function climb(context: MovementGenerationContext, out: MovementCandidates): void {
  const { x, y, z } = context.state.node.feet;
  const here = context.feetCell;
  const insideClimbable = here.kind === "loaded" && here.traits.climbable;
  const below = context.support;
  const overClimbable = below.kind === "loaded" && below.traits.climbable;
  if (!insideClimbable && !overClimbable) return;
  if (overClimbable || insideClimbable) {
    const feet = prepareCell(x, y - 1, z, context);
    if (feet !== NO_CELL && (insideClimbable || climbableEndsOnSafeGround(context, x, y - 1, z)))
      out
        .open("climb", x, y - 1, z)
        .cell(feet)
        .offer();
  }
  if (!insideClimbable) return;
  const feet = prepareCell(x, y + 1, z, context);
  if (feet === NO_CELL) return;
  const head = prepareHeadCell(x, y + 2, z, context);
  if (head === NO_CELL) return;
  out
    .open("climb", x, y + 1, z)
    .cell(feet)
    .cell(head)
    .offer();
}

function surface(context: MovementGenerationContext, out: MovementCandidates): void {
  if (!context.policy.allowSwimming) return;
  const { x, y, z } = context.state.node.feet;
  const feet = context.feetCell;
  const head = look(context, x, y + 1, z);
  const air = look(context, x, y + 2, z);
  if (
    feet.kind !== "loaded" ||
    feet.traits.liquid !== "water" ||
    head.kind !== "loaded" ||
    head.traits.liquid !== "water" ||
    air.kind !== "loaded" ||
    air.traits.liquid !== null ||
    !isHeadPassable(air)
  )
    return;
  const destination = prepareCell(x, y + 1, z, context);
  const destinationHead = prepareHeadCell(x, y + 2, z, context);
  if (destination !== NO_CELL && destinationHead !== NO_CELL) {
    out
      .open("swim", x, y + 1, z)
      .cell(destination)
      .cell(destinationHead)
      .offer();
  }
}

function verticalSwim(context: MovementGenerationContext, out: MovementCandidates): void {
  if (!context.policy.allowSwimming || !context.policy.dive || !isWater(context.feetCell)) return;
  const { x, y, z } = context.state.node.feet;
  for (const dy of [-1, 1]) {
    if (!isWater(look(context, x, y + dy, z))) continue;
    const feet = prepareCell(x, y + dy, z, context);
    const head = prepareHeadCell(x, y + dy + 1, z, context);
    if (feet !== NO_CELL && head !== NO_CELL)
      out.open("swim", x, y + dy, z).cell(feet).cell(head).offer();
  }
}

function pillar(context: MovementGenerationContext, out: MovementCandidates): void {
  if (!canPlace(context)) return;
  const { x, y, z } = context.state.node.feet;
  if (context.feetCell.kind === "unloaded") return;
  const feet = prepareCell(x, y + 1, z, context);
  const head = prepareHeadCell(x, y + 2, z, context);
  if (feet === NO_CELL || head === NO_CELL) return;
  out
    .open("pillar", x, y + 1, z)
    .cell(feet)
    .cell(head);
  if (bridgePlacement(context, x, y, z, out)) out.offer();
}

function directDownward(context: MovementGenerationContext, out: MovementCandidates): void {
  if (!context.policy.allowDownward) return;
  const { x, z } = context.state.node.feet;
  const y = context.state.node.feet.y - 1;
  if (!isStandableTop(look(context, x, y - 1, z))) return;
  const destination = prepareCell(x, y, z, context);
  if (destination === NO_CELL || !context.cells.cellDug(destination)) return;
  out.open("downward", x, y, z).cell(destination).offer();
}


export function createMovementCatalogue(): MovementCatalogue {
  const cells = new ExpansionCells();
  const movements = new MovementCandidates();
  const approach = new Approach();
  return {
    generate(state, generation, digContext) {
      const feet = state.node.feet;
      const world = generation.world;
      cells.begin(feet, world, state.overlay);
      const view = cells.view;
      let sight: StanceSight | undefined;
      let takeoffHead: number | undefined;
      let ownHead: number | undefined;
      const context: MovementGenerationContext = {
        world,
        policy: generation.policy,
        player: generation.player,
        protectedFeet: generation.protectedFeet,
        stepField: generation.stepField,
        scaffold: generation.policy.scaffold,
        state,
        digContext,
        view,
        cells,
        get sight() {
          return (sight ??= stanceSight(view.blockAt, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }));
        },
        feetCell: cells.look(feet.x, feet.y, feet.z),
        support: cells.look(feet.x, feet.y - 1, feet.z),
        get takeoffHead() {
          return (takeoffHead ??= prepareHeadCell(feet.x, feet.y + 2, feet.z, context));
        },
        get ownHead() {
          return (ownHead ??= prepareHeadCell(feet.x, feet.y + 1, feet.z, context));
        },
      };
      movements.begin(context);
      for (const direction of CARDINALS) {
        const column = approach.aim(context, direction.x, direction.z);
        ascend(context, column, movements);
        if (!traverse(context, column, movements)) {
          const floating = swim(context, column, movements);
          if (!floating) bridge(context, column, movements);
          if (!floating || canOccupyWater(context, column.x, column.y, column.z)) {
            fall(context, column, movements);
          }
        }
        descend(context, direction.x, direction.z, movements);
        gapJumps(context, direction.x, direction.z, movements);
      }
      for (const direction of DIAGONALS) {
        if (generation.policy.dive && waterOccupancy(view.blockAt, feet.x, feet.y, feet.z) === "submerged") continue;
        if (!diagonalClear(context, direction.x, direction.z)) continue;
        const column = approach.aim(context, direction.x, direction.z);
        ascend(context, column, movements);
        if (!traverse(context, column, movements) && !swim(context, column, movements)) {
          bridge(context, column, movements);
        }
      }
      directDownward(context, movements);
      climb(context, movements);
      surface(context, movements);
      verticalSwim(context, movements);
      pillar(context, movements);
      return movements;
    },
  };
}
