import { type CombatDecisionFacts, type CombatPurpose, decideCombatResponse } from "../policy/combat/decision.js";
import type { HostileDirective } from "../policy/combat/response.js";
import type { CombatOutcome, CombatResult } from "./contract.js";

export type FightOutcome = CombatOutcome | (CombatResult<"response_required"> & { readonly observation: string; readonly response: HostileDirective | null });
export type EngagementRecovery =
  { readonly kind: "recovered" } | { readonly kind: "blocked"; readonly observation: string };

export interface EngagementOperations {
  readonly purpose: Extract<CombatPurpose, { kind: "pursuit" | "contact_defence" }>;
  observe(): CombatDecisionFacts;
  record(facts: CombatDecisionFacts, response: HostileDirective): void;
  fight(options?: { readonly defending: boolean }): Promise<FightOutcome>;
  recover(): Promise<EngagementRecovery>;
  deflect(targetId: number): Promise<void>;
}

export async function runEngagement(signal: AbortSignal, operations: EngagementOperations): Promise<CombatOutcome> {
  const evidence = {
    targetId: operations.purpose.targetId,
    attacks: 0,
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
    stylesUsed: [] as CombatOutcome["stylesUsed"][number][],
    weaponsUsed: [] as string[],
  };
  let defending = false;
  let committed: HostileDirective | null = null;
  const purpose = (): EngagementOperations["purpose"] | { kind: "contact_defence"; targetId: number } =>
    defending ? { kind: "contact_defence", targetId: operations.purpose.targetId } : operations.purpose;
  try {
    for (;;) {
      signal.throwIfAborted();
      const facts = operations.observe();
      if (facts.health <= 0) return { ...evidence, kind: "bot_died" };
      const response: HostileDirective = committed ?? decideCombatResponse(facts, purpose());
      committed = null;
      operations.record(facts, response);
      switch (response.kind) {
        case "deflect":
          await operations.deflect(response.targetId);
          break;
        case "hide":
        case "evade": {
          const recovery = await operations.recover();
          signal.throwIfAborted();
          const after = operations.observe();
          if (after.health <= 0) return { ...evidence, kind: "bot_died" };
          if (recovery.kind === "blocked") {
            const attacker = after.contacts.find(
              (contact) => contact.id === operations.purpose.targetId && contact.relationship.defend && contact.inContact,
            );
            if (!defending && operations.purpose.kind === "pursuit" && attacker) {
              defending = true;
              break;
            }
            return { ...evidence, kind: "capability_blocked", reason: "recovery", observation: recovery.observation };
          }
          break;
        }
        case "fight": {
          const result = await operations.fight({ defending });
          evidence.attacks += result.attacks;
          evidence.shieldRaisedSwings += result.shieldRaisedSwings;
          evidence.projectileGuards += result.projectileGuards;
          evidence.explosions += result.explosions;
          evidence.stylesUsed = [...new Set([...evidence.stylesUsed, ...result.stylesUsed])];
          evidence.weaponsUsed = [...new Set([...evidence.weaponsUsed, ...result.weaponsUsed])];
          if (result.kind !== "response_required") return { ...result, ...evidence };
          if (result.response?.kind === "hide") committed = result.response;
          break;
        }
        case "constrained":
          return {
            ...evidence,
            kind: "capability_blocked",
            reason:
              operations.purpose.kind === "pursuit" && facts.health < operations.purpose.minimumHealth
                ? "recovery"
                : "policy",
            observation: response.reason,
          };
        case "none":
          return { ...evidence, kind: "target_lost" };
      }
    }
  } catch (cause) {
    if (signal.aborted && cause === signal.reason) return { ...evidence, kind: "cancelled" };
    throw cause;
  }
}
