import type { UnrestoredPassage } from "./execution/opened-passages.js";
import type { ClosestNodeEvidence, SearchEvidence, SearchLimitEvidence } from "./search/search-result.js";
import type { MovementFailure } from "./execution/movement-failure.js";
export type SearchReason =
  | "initial"
  | "segment_continuation"
  | "arrival_continuation"
  | "calculation_failure"
  | "alternate_arrival"
  | "world_changed"
  | "start_changed"
  | "movement_failed"
  | "goal_revised";

export interface NavigationEvidence {
  readonly unrestoredPassages: readonly UnrestoredPassage[];
  readonly cleanup: {
    readonly listeners: number;
    readonly controls: number;
    readonly expectations: number;
  };
}

export type NavigationSettlement =
  | { readonly kind: "completed" }
  | {
      readonly kind: "stopped";
      readonly reason: string;
    }
  | { readonly kind: "failed"; readonly failure: NavigationFailure };

export type NavigationFailure =
  | { readonly kind: "invalid_goal"; readonly observation: string }
  | { readonly kind: "world_unavailable"; readonly observation: string }
  | {
      readonly kind: "no_path";
      readonly search: SearchEvidence;
      readonly closest: ClosestNodeEvidence;
      readonly after?: MovementFailure;
    }
  | {
      readonly kind: "search_limit";
      readonly search: SearchEvidence;
      readonly limit: SearchLimitEvidence;
      readonly after?: MovementFailure;
    }
  | {
      readonly kind: "no_progress";
      readonly reason:
        | "repeated_search"
        | "repeated_execution_checkpoint"
        | "repeated_movement_failure"
        | "planning_stalled"
        | "pinned_body";
      readonly observation: string;
      readonly movement?: MovementFailure;
    }
  | { readonly kind: "movement_failed"; readonly movement: MovementFailure }
  | { readonly kind: "resource_changed"; readonly observation: string }
  | { readonly kind: "restoration_incomplete"; readonly observation: string }
  | { readonly kind: "internal_error"; readonly message: string };

export type NavigationOutcome = NavigationSettlement & { readonly evidence: NavigationEvidence };

export type NavigationCalculationFailure = Extract<
  NavigationFailure,
  { readonly kind: "no_path" } | { readonly kind: "search_limit" }
>;
