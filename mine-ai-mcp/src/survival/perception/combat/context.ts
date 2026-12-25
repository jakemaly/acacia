import type { CombatPerception } from "./observations.js";
import type { HostileKnowledge } from "./threats.js";
import { DEFAULT_COMBAT_POLICY, type CombatPolicy } from "../../policy/combat/contract.js";
import { DEFAULT_FOOD_POLICY, type FoodPolicy, type SurvivalPolicy } from "../../policy/contract.js";
import type { SurvivalResources } from "../../state/resources.js";

export interface HostileContext extends HostileKnowledge {
  readonly survival?: SurvivalResources;
  readonly unreachableIds: ReadonlySet<number>;
  readonly policy?: Readonly<CombatPolicy>;
  readonly food?: Readonly<FoodPolicy>;
  readonly blockedResponses?: ReadonlySet<string>;
}

export interface ResponseContext extends HostileContext {
  readonly survival: SurvivalResources;
  readonly policy: Readonly<CombatPolicy>;
  readonly food: Readonly<FoodPolicy>;
  readonly perception: Pick<CombatPerception, "read" | "creeperClearance" | "tick" | "resolvedIds">;
}

export function contextPolicy(
  context: Pick<HostileContext, "policy" | "food">,
): () => Readonly<Pick<SurvivalPolicy, "combat" | "food">> {
  return () => ({ combat: context.policy ?? DEFAULT_COMBAT_POLICY, food: context.food ?? DEFAULT_FOOD_POLICY });
}
