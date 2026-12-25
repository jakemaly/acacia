import type {
  MovementControlIntent,
  MovementController,
  MovementExecution,
  MovementSnapshot,
} from "./movement-controller.js";
import type { AttemptToken } from "./mutations.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import type { NavigationObservation, Position3, WorldView } from "../world/world.js";
export type { MovementExecution } from "./movement-controller.js";

export interface EffectHandle {
  readonly completion: Promise<{ kind: "accepted" } | { kind: "failed"; observation: string }>;
  readonly issued: boolean;
  cancel(): void;
}
export type MovementPreparation =
  | { readonly kind: "ready"; readonly controller: MovementController }
  | { readonly kind: "completed"; readonly arrival: PlannedStep["validArrivals"][number] }
  | { readonly kind: "failed"; readonly observation: string };

export interface NavigationBot {
  observe(): NavigationObservation;
  movementSnapshot(): MovementSnapshot;
  prepareMovement(
    step: PlannedStep,
    token: AttemptToken,
    signal: AbortSignal,
    execution: MovementExecution,
    snapshot: () => MovementSnapshot,
  ): Promise<MovementPreparation>;
  applyMovementSteering(target: Position3): void;
  applyMovementControls(intent: MovementControlIntent): void;
  subscribePhysicsTick(listener: () => void): () => void;
  describeMovementFailure(step: PlannedStep): string;
  startEffect(
    operation: Exclude<PlannedOperation, { kind: "move" }>,
    token: AttemptToken,
    signal: AbortSignal,
  ): EffectHandle;
  stabilize(signal: AbortSignal): Promise<{ kind: "stable" } | { kind: "failed"; observation: string }>;
  centerOnCell(cell: Position3, signal: AbortSignal): Promise<boolean>;
  holdPosition(world: WorldView): () => void;
  clearOwnedControls(): void;
  readonly ownedControlCount: number;
}
