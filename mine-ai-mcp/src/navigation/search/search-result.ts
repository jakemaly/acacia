import type { BlockPosition } from "../world/world.js";

export interface ClosestNodeEvidence {
  readonly position: BlockPosition;
  readonly heuristic: number;
  readonly routeCost: number;
  readonly basis: "best_heuristic_search_node";
}

export interface SearchLimitEvidence {
  readonly kind: "search_time" | "radius";
  readonly limit: number;
  readonly observed: number;
  readonly closest: ClosestNodeEvidence;
}

export interface SearchLimits {
  readonly primaryTimeoutMs?: number;
  readonly failureTimeoutMs?: number;
  readonly maximumRadius?: number;
}

export interface SearchProgressNodeEvidence {
  readonly position: BlockPosition;
  readonly heuristic: number;
  readonly routeCost: number;
  readonly depth: number;
}

export interface PartialRouteCheckpoint {
  readonly threshold: number;
  readonly outcome: "segment_ready" | "no_progress_candidate";
  readonly selectedBy: "goal" | "long_progress" | "progress" | "closest";
  readonly openNodes: number;
  readonly start: SearchProgressNodeEvidence;
  readonly closest: SearchProgressNodeEvidence;
  readonly selected: SearchProgressNodeEvidence;
  readonly closestGenerated?: SearchProgressNodeEvidence;
  readonly mostPermissiveProgress?: {
    readonly coefficient: number;
    readonly score: number;
    readonly requiredBelow: number;
    readonly node: SearchProgressNodeEvidence;
  };
}

export interface SearchEvidence {
  readonly queued: number;
  readonly visited: number;
  readonly generated: number;
  readonly slices: number;
  readonly computeMs: number;
}
