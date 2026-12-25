import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import { combatDecisionEvidence, decideCombatResponse, LOSING_GROUP } from "../policy/combat/decision.js";
import { recoveryHealth } from "../policy/combat/health.js";
import { contextPolicy, type ResponseContext } from "../perception/combat/context.js";
import { losingGroupNearby } from "../perception/combat/losing-group.js";
import { incomingFireball } from "../perception/combat/fireball.js";
import { HOSTILE_OBSERVATION_RANGE } from "../perception/combat/threats.js";
import { evade } from "../responses/evade.js";
import { hideInPlace } from "../responses/hide.js";
import type { EngagementRecovery } from "./engagement.js";
import { observeCombatDecision } from "./observation.js";
import { deflectWithinCombat } from "./respond.js";
import { answeredResponses, responseScope } from "../responses/scopes/response.js";
import type { Facts } from "../../utils/facts.js";

export async function duringRecovery<T>(bot: Bot, parent: AbortSignal, allowed: (id: number) => boolean,
  run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  parent.throwIfAborted();
  const urgent = new AbortController();
  const check = () => {
    if (urgent.signal.aborted || parent.aborted) return;
    const shot = incomingFireball(bot, HOSTILE_OBSERVATION_RANGE);
    if (shot && allowed(shot.id)) urgent.abort();
  };
  bot.on("physicsTick", check);
  try {
    const result = await run(AbortSignal.any([parent, urgent.signal]));
    parent.throwIfAborted();
    return urgent.signal.aborted ? undefined : result;
  } catch (error) {
    parent.throwIfAborted();
    if (!urgent.signal.aborted || (error !== urgent.signal.reason && !(error instanceof Error && error.name === "AbortError"))) throw error;
    return undefined;
  } finally {
    bot.off("physicsTick", check);
  }
}

export async function recoverCombatHealth(
  bot: Bot,
  navigation: NavigationRuntime,
  context: ResponseContext,
  signal: AbortSignal,
  recordDecision: (evidence: Facts) => void,
): Promise<EngagementRecovery> {
  const survival = context.survival;
  const policy = contextPolicy(context);
  const attempted = new Set<string>();
  const failures: string[] = [];
  const observed: ResponseContext = {
    ...context,
    survival,
    get blockedResponses() {
      return new Set([...answeredResponses(bot, policy, survival), ...attempted]);
    },
  };
  const mayDeflect = (id: number) => {
    if (!policy().combat.melee || context.blockedResponses?.has("deflect")) return false;
    const scope = responseScope(bot, policy, "deflect", id);
    return !survival.answered.find(scope.capability, scope.scope);
  };
  for (;;) {
    signal.throwIfAborted();
    if (bot.health <= 0) return { kind: "blocked", observation: "The bot died during recovery." };
    const facts = observeCombatDecision(bot, observed);
    const purpose = { kind: "recovery", targetId: null } as const;
    const response = decideCombatResponse(facts, purpose);
    recordDecision(combatDecisionEvidence(facts, purpose, response));
    if (response.kind === "deflect") {
      await deflectWithinCombat(bot, response.targetId, observed, signal);
      continue;
    }
    if (response.kind !== "hide" && response.kind !== "evade")
      return {
        kind: "blocked",
        observation: [
          ...failures,
          response.kind === "constrained" ? response.reason : "Immediate defence must settle before recovery.",
        ].join(" "),
      };
    const scope = responseScope(bot, policy, response.kind);
    if (response.kind === "hide") {
      const result = await duringRecovery(bot, signal, mayDeflect, recoverySignal => hideInPlace(bot, {
        signal: recoverySignal,
        threatContext: observed,
        recoverTo: recoveryHealth(policy().combat),
        maximumMs: policy().combat.recovery_timeout_ms,
        ...(losingGroupNearby(bot, observed, LOSING_GROUP) && { holdWhile: () => losingGroupNearby(bot, observed) }),
      }));
      if (!result) continue;
      if (result.kind === "recovered") return { kind: "recovered" };
      const why = result.error ?? `Recovery stopped at health ${bot.health}, hunger ${bot.food}.`;
      failures.push(why);
      if (result.kind === "held") return { kind: "blocked", observation: failures.join(" ") };
      survival.answered.remember(scope, { kind: "enclosure_failed", why });
      if (attempted.has("evade")) return { kind: "blocked", observation: failures.join(" ") };
    } else {
      const cell = bot.entity.position.floored();
      const result = await duringRecovery(bot, signal, mayDeflect, recoverySignal =>
        evade(bot, navigation, response, observed, bot.health, recoverySignal));
      if (!result) continue;
      attempted.add("evade");
      if (result.result.kind !== "separated" || cell.equals(bot.entity.position.floored())) {
        const why =
          "reason" in result.result ? result.result.reason : "Withdrawal did not establish a different recovery cell.";
        survival.answered.remember(scope, { kind: "escape_failed", why });
        return { kind: "blocked", observation: [...failures, why].join(" ") };
      }
    }
  }
}
