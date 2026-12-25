import type { NavigationObservation, WorldView } from "../world/world.js";
import type { DigContext } from "../movements/policy.js";
import type { GeneratedMovement, GenerationContext, PlanningNode, PlanningState } from "../movements/catalogue.js";
export type GoalEndPredicate = (node: PlanningNode, observation: NavigationObservation) => boolean;

export type ResolvedGoal =
  | {
      readonly kind: "active";
      readonly revision: string;
      heuristic(node: PlanningNode): number;
      isSatisfied(node: PlanningNode, world: WorldView): boolean;
      finish?(state: PlanningState, context: GenerationContext, digContext: DigContext): GeneratedMovement | null;
    }
  | { readonly kind: "invalid"; readonly observation: string };

export interface Goal {
  resolve(observation: NavigationObservation): ResolvedGoal;
}
