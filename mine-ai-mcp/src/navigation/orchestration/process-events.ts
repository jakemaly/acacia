import type { NavigationObservation } from "../world/world.js";
import type { NavigationCalculationFailure } from "../outcome.js";
import type { PlanningNode } from "../movements/catalogue.js";

export interface NavigationArrival {
  readonly goalRevision: string;
  readonly node: PlanningNode;
  readonly observation: NavigationObservation;
  readonly signal: AbortSignal;
}

export type NavigationArrivalResult = { readonly kind: "completed" } | { readonly kind: "continue" };

export interface NavigationCalculationFailureEvent {
  readonly failure: NavigationCalculationFailure;
  readonly observation: NavigationObservation;
  readonly signal: AbortSignal;
}

export type NavigationCalculationFailureResult = { readonly kind: "completed" } | { readonly kind: "continue" };

export function describeCalculationFailure(failure: NavigationCalculationFailure): string {
  const closest = failure.kind === "no_path" ? failure.closest : failure.limit.closest;
  const where = `closest node was ${closest.position.x},${closest.position.y},${closest.position.z}`;
  const { visited, generated, computeMs } = failure.search;
  const spent = `${Math.round(computeMs)} ms compute`;
  const work = `visited ${visited} nodes, generated ${generated}`;
  const stopped =
    failure.kind === "no_path"
      ? `no path found after ${spent}`
      : failure.limit.kind === "search_time"
        ? `search timed out after ${spent} (limit ${failure.limit.limit} ms); no path or usable partial route found`
        : `search radius limit ${failure.limit.limit} blocks reached after ${spent}; no path or usable partial route found`;
  const what = `${stopped}; ${work}; ${where}`;
  return failure.after ? `${what}, while replanning after a movement failure: ${failure.after.observation}` : what;
}
