import type { ResponseDecision } from "./decision.js";
import { REGENERATION_HUNGER } from "../../world/food.js";

export type FireEscapeReason = "contact" | "advancing_lava";

export interface FireFacts {
  readonly reason: FireEscapeReason;
  readonly advancing: boolean;
  readonly inLava: boolean;
  readonly inFire: boolean;
  readonly burning: boolean;
  readonly escapeAvailable: boolean;
}

export function decideFireResponse(facts: FireFacts): ResponseDecision<FireEscapeReason> {
  if (!facts.advancing && !facts.inLava && !facts.inFire && !facts.escapeAvailable)
    return {
      kind: "stand_down",
      candidates: [
        {
          response: "escape_fire",
          excluded: {
            kind: "infeasible_now",
            premise: "No reachable water; the body is outside active fire and lava.",
          },
        },
      ],
    };
  return {
    kind: "respond",
    response: facts.reason,
    name: "escape_fire",
    reason: `[FIRE] ${facts.reason}: leave the active fire source or extinguish residual burning`,
  };
}
export const BREATH_SURFACE_AIR = 12;

export const BREATH_ROOF_AIR = 18;

export const SURFACE_MAXIMUM_TICKS = 600;

export const DROWNING_TICKS_PER_HEALTH = 10;
export const ESCAPE_MARGIN_TICKS = 20;

export function survivableSubmergedTicks(airTicks: number, health: number): number {
  return Math.max(0, airTicks + health * DROWNING_TICKS_PER_HEALTH - ESCAPE_MARGIN_TICKS);
}
export const HUNGER_EAT_THRESHOLD = 14;

export function needsBreathResponse(air: number, roof: string | null): boolean {
  return air <= (roof === null ? BREATH_SURFACE_AIR : BREATH_ROOF_AIR);
}

export interface SurfaceResponse {
  readonly airBefore: number;
  readonly maximumTicks: number;
}

export function decideBreathResponse(air: number): ResponseDecision<SurfaceResponse> {
  return {
    kind: "respond",
    response: { airBefore: air, maximumTicks: SURFACE_MAXIMUM_TICKS },
    name: "surface",
    reason: `[BREATH] surface at air ${air}.`,
  };
}

export const SATURATION_EAT_HEALTH = 10;

export function needsFood(health: number, hunger: number, saturation = Number.POSITIVE_INFINITY): boolean {
  return (
    hunger <= HUNGER_EAT_THRESHOLD ||
    (health < 20 && hunger < REGENERATION_HUNGER) ||
    (health < SATURATION_EAT_HEALTH && hunger < 20 && saturation <= 0)
  );
}

export interface HungerFacts {
  readonly food: number;
  readonly health: number;
  readonly combatActive: boolean;
  readonly bodyBusy: boolean;
  readonly inFireOrLava?: boolean;
  readonly selectedFood: string | null;
  readonly withheldRaw: string | null;
  readonly rawFoodRule: string | null;
}

export function decideHungerResponse(facts: HungerFacts): ResponseDecision<string> {
  if (facts.combatActive) return { kind: "handled", by: "combat" };
  if (facts.bodyBusy) return { kind: "handled", by: "survival_response" };
  if (facts.inFireOrLava) return {
    kind: "stand_down",
    candidates: [{ response: "eat", excluded: { kind: "infeasible_now", premise: "The body is still in fire or lava." } }],
  };
  if (facts.selectedFood === null && facts.withheldRaw !== null)
    return {
      kind: "stand_down",
      candidates: [
        {
          response: "eat",
          excluded: {
            kind: "infeasible_now",
            premise: `Only uncooked ${facts.withheldRaw} is carried and ${facts.rawFoodRule ?? "policy holds it back"}.`,
          },
        },
      ],
    };
  if (facts.selectedFood === null)
    return {
      kind: "stand_down",
      candidates: [{ response: "eat", excluded: { kind: "missing_equipment", item: "food" } }],
    };
  return {
    kind: "respond",
    response: facts.selectedFood,
    name: "eat",
    reason: `[HUNGER] eat ${facts.selectedFood} at hunger ${facts.food}.`,
  };
}

export function decideFootingResponse(facts: { readonly combatActive: boolean; readonly bucketNeeded?: boolean }): ResponseDecision<"recover_footing"> {
  return facts.combatActive && !facts.bucketNeeded
    ? { kind: "handled", by: "combat" }
    : {
        kind: "respond",
        response: "recover_footing",
        name: "recover_footing",
        reason: facts.bucketNeeded ? "A damaging fall needs immediate water placement" : "External impulse threatens footing",
      };
}
