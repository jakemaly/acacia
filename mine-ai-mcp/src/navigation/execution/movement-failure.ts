import type { BlockPosition } from "../world/world.js";

export type MovementPhase = "aligning" | "breaking" | "placing" | "activating" | "moving" | "confirming";

export interface MovementFailure {
  readonly kind: "precondition_changed" | "operation_failed" | "no_progress" | "unstable";
  readonly stepId: string;
  readonly phase: MovementPhase;
  readonly observation: string;
  readonly operation?: { readonly kind: "break" | "place" | "activate"; readonly position: BlockPosition };
}
