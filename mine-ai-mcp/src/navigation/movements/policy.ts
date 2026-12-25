import type { BlockObservation, BlockPosition, WorldView } from "../world/world.js";
import type { MovementKind } from "./movement.js";
import type { DiveAdmission } from "../world/swimming.js";

export interface ToolSelection {
  readonly itemType: number | null;
  readonly expectedTicks: number;
}

export interface BreakEvaluation {
  readonly decision: PolicyDecision;
  readonly tool: ToolSelection;
}

export interface DigContext {
  readonly submergedAtEyes: boolean;
  readonly onGround: boolean;
  readonly aquaAffinity: boolean;
  readonly effects: Readonly<Record<string, number>>;
}

export interface DigTimeEstimator {
  estimate(block: BlockObservation, tool: ToolSelection, context: DigContext): number;
}

export type PolicyDecision =
  | { readonly kind: "allowed" }
  | { readonly kind: "prohibited"; readonly reason: string; readonly cause?: "opens_into_liquid" }
  | { readonly kind: "penalized"; readonly reason: string; readonly cost: number };

export const BREAK_OPENS_INTO_LIQUID = "breaking this block would open the route into liquid";

export interface ScaffoldSelection {
  readonly stateId: number;
  readonly itemType: number;
  readonly stateIdByAxis?: Readonly<Record<"x" | "y" | "z", number>>;
}

export interface MovementPolicy {
  readonly dive?: DiveAdmission;
  readonly allowDigging: boolean;
  readonly allowPlacing: boolean;
  readonly allowDoors: boolean;
  readonly allowSwimming: boolean;
  readonly allowParkour: boolean;
  readonly allowSprinting: boolean;
  readonly allowDownward: boolean;
  readonly maximumDrop: number;
  readonly maximumBucketDrop?: number;
  readonly scaffold: ScaffoldSelection | null;
  readonly placementPenalty: number;
  readonly movementTicks: Readonly<Record<MovementKind, number>>;
  readonly digTimeEstimator: DigTimeEstimator;
  evaluateBreak(block: BlockObservation, position: BlockPosition, world: WorldView): BreakEvaluation;
  priceBreak(block: BlockObservation, x: number, y: number, z: number, world: WorldView): BreakEvaluation;
  confirmBreak(block: BlockObservation, position: BlockPosition, world: WorldView): PolicyDecision;
  decideStep(x: number, y: number, z: number, world: WorldView): PolicyDecision;
  decideMovement?(kind: MovementKind, from: BlockPosition, to: BlockPosition): PolicyDecision;
  decidePlace(x: number, y: number, z: number, world: WorldView): PolicyDecision;
}

const DEFAULT_TICKS: Readonly<Record<MovementKind, number>> = Object.freeze({
  walk: 5,
  sprint: 4,
  step_up: 8,
  pillar: 12,
  jump: 12,
  sprint_jump: 16,
  parkour: 20,
  downward: 6,
  drop: 6,
  bucket_drop: 46,
  swim: 10,
  climb: 10,
});

const NO_TOOL: ToolSelection = { itemType: null, expectedTicks: 20 };
const ALLOWED: PolicyDecision = { kind: "allowed" };

export function createMovementPolicy(overrides: Partial<MovementPolicy> = {}): MovementPolicy {
  const oneStep = overrides.evaluateBreak;
  const priceBreak =
    overrides.priceBreak ??
    (oneStep &&
      ((block: BlockObservation, x: number, y: number, z: number, world: WorldView) =>
        oneStep(block, { x, y, z }, world)));
  const confirmBreak = overrides.confirmBreak ?? (() => ALLOWED);
  const evaluateBreak =
    oneStep ??
    (priceBreak &&
      ((block: BlockObservation, position: BlockPosition, world: WorldView): BreakEvaluation => {
        const priced = priceBreak(block, position.x, position.y, position.z, world);
        if (priced.decision.kind === "prohibited") return priced;
        const confirmed = confirmBreak(block, position, world);
        return confirmed.kind === "prohibited" ? { decision: confirmed, tool: priced.tool } : priced;
      }));
  const base: MovementPolicy = {
    allowDigging: true,
    allowPlacing: true,
    allowDoors: true,
    allowSwimming: true,
    allowParkour: true,
    allowSprinting: true,
    allowDownward: true,
    maximumDrop: 3,
    scaffold: null,
    placementPenalty: 8,
    movementTicks: DEFAULT_TICKS,
    digTimeEstimator: {
      estimate: (_block, tool, context) => {
        const waterPenalty = context.submergedAtEyes && !context.aquaAffinity ? 5 : 1;
        const airbornePenalty = context.onGround ? 1 : 5;
        return tool.expectedTicks * waterPenalty * airbornePenalty;
      },
    },
    evaluateBreak: (block) => ({
      decision:
        block.kind === "loaded" && block.traits.safeToBreak
          ? ALLOWED
          : { kind: "prohibited", reason: "block is not safe to break" },
      tool: NO_TOOL,
    }),
    priceBreak: (block, x, y, z, world) => base.evaluateBreak(block, { x, y, z }, world),
    confirmBreak: () => ALLOWED,
    decideStep: () => ALLOWED,
    decidePlace: () => ALLOWED,
  };

  return Object.freeze({
    ...base,
    ...overrides,
    ...(evaluateBreak && priceBreak ? { evaluateBreak, priceBreak, confirmBreak } : {}),
    movementTicks: Object.freeze({ ...DEFAULT_TICKS, ...overrides.movementTicks }),
  });
}
