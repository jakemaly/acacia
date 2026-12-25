import { isDeepStrictEqual } from "node:util";
import type { Bot, BotEvents } from "mineflayer";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { ResponseContext } from "../perception/combat/context.js";
import type { CombatController } from "../combat/contract.js";
import { answeredResponseEntries, answeredResponses, responseScope } from "../responses/scopes/response.js";
import { responsePolicyChanged } from "../policy/combat/permissions.js";
import { decideHostileReflex } from "../policy/combat/reflex-decision.js";

import type { NavigationRuntime } from "../../navigation/index.js";
import { BodyAbort } from "../../session/abort.js";
import { observeCombatDecision } from "../combat/observation.js";
import type { ReflexDriver } from "../control/driver.js";
import { incomingFireball } from "../perception/combat/fireball.js";
import { HOSTILE_OBSERVATION_RANGE, isHostile, observeHostileContact } from "../perception/combat/threats.js";
import { combatDecisionEvidence, decideCombatResponse } from "../policy/combat/decision.js";

import { executeHostileResponse } from "../combat/respond.js";
import { fortressReturnCanResume } from "../combat/return-guard.js";
import {
  type HostileSettlement,
} from "../combat/response-result.js";
import {
  completeResponse,
  describeResponse,
  responseContinuation,
  responseFailure,
} from "../combat/settlement.js";
import type { HostileResponse } from "../policy/combat/response.js";

import type { Facts } from "../../utils/facts.js";
import type { Vec3 } from "vec3";
import type { ResponseDecision } from "../policy/decision.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { encounterBaseline, type EncounterEvidence } from "../responses/encounter.js";
import { ensureOffHandShield, holdsShield, OFF_HAND_SLOT } from "../weapons/equipment.js";

type ShieldPreparation = { readonly kind: "prepare_shield" };
type ShieldPrepared = { readonly kind: "shield_prepared"; readonly equipped: boolean; readonly error: string | null };

export const HOSTILE_REFLEX = "hostile_reflex" as const;

export interface HostileReflex extends AsyncDisposable {
  readonly threats: ResponseContext;
  activeResponse(): HostileResponse["kind"] | null;
}

export function attachHostileReflex(
  bot: Bot,
  driver: ReflexDriver,
  navigation: NavigationRuntime,
  controller: CombatController,
  perception: CombatPerception,
): HostileReflex {
  const policy = controller.policy;
  const { resolvedIds, attackerIds } = perception;
  const encounterThreats = new Set<number>();
  let activeResponse: HostileResponse["kind"] | null = null;
  let responseRevision = policy.snapshot().revision;
  let previousPolicy = policy.combat;
  let previousFood = policy.food;
  let closing: Promise<void> | null = null;
  const answeredAttacks = new Map<number, number>();
  const unreachableIds = new Set<number>();
  let failedEscape: { readonly at: Vec3; readonly tick: number; readonly ids: ReadonlySet<number>; readonly attempts: number } | null = null;
  const unalteredEscape = (ids: readonly number[]) => failedEscape !== null &&
    perception.tick - failedEscape.tick <= 20 && bot.entity.position.distanceTo(failedEscape.at) < 1.5 &&
    ids.length > 0 && ids.every((id) => failedEscape!.ids.has(id));
  const failedEscapeEntry = (ids: readonly number[]) => {
    if (!failedEscape || failedEscape.attempts < 2 || !unalteredEscape(ids)) return null;
    return driver.answered.find("combat.evade", `cell:${failedEscape.at.floored()}`);
  };

  const context: ResponseContext = {
    perception,
    resolvedIds,
    attackerIds,
    survival: driver,
    get policy() {
      return policy.combat;
    },
    get food() {
      return policy.food;
    },
    unreachableIds,
    get blockedResponses() {
      return answeredResponses(bot, () => policy.effective, driver);
    },
  };

  const unsubscribePolicy = policy.onChange(async (snapshot) => {
    const changed = activeResponse && (
      responsePolicyChanged(previousPolicy, policy.combat, activeResponse) ||
      (activeResponse === "hide" && !isDeepStrictEqual(previousFood, policy.food))
    );
    previousPolicy = policy.combat;
    previousFood = policy.food;
    if (changed)
      await driver.cancel(
        HOSTILE_REFLEX,
        new BodyAbort({ kind: "policy_changed", revision: snapshot.revision }, "Combat policy changed."),
      );
  });
  const transition = (pending: Promise<void>) => {
    void pending.catch((cause) => policy.constrain(message(cause)));
  };
  const resetPolicy = () => {
    encounterThreats.clear();
    answeredAttacks.clear();
    failedEscape = null;
    transition(policy.reset("Death or dimension change; defaults restored."));
  };
  bot.on("death", resetPolicy);
  let dimension = bot.game.dimension;
  const dimensionChanged = () => {
    if (dimension === bot.game.dimension) return;
    dimension = bot.game.dimension;
    resetPolicy();
  };
  bot.on("game", dimensionChanged);

  const freshAttack: BotEvents["entityHurt"] = (victim, source) => {
    if (victim.id !== bot.entity.id || !isHostile(source)) return;
    unreachableIds.delete(source.id);
    for (const kind of ["fight", "hide", "evade"] as const) {
      if (kind === "evade" && failedEscapeEntry([source.id])) continue;
      const scope = responseScope(bot, () => policy.effective, kind, kind === "fight" ? source.id : undefined);
      driver.answered.forget(scope.capability, scope.scope);
    }
  };
  bot.on("entityHurt", freshAttack);
  const forgetDeparted: BotEvents["entityGone"] = (entity) => { answeredAttacks.delete(entity.id); };
  bot.on("entityGone", forgetDeparted);

  const registration = driver.register({
    name: HOSTILE_REFLEX,
    sense: () => {
      transition(policy.refresh());
      const contacts = observeHostileContact(bot, context).filter(
        (contact) => !policy.hostileReflexHeld(contact.name),
      );
      for (const contact of contacts) encounterThreats.add(contact.id);
      for (const id of encounterThreats) {
        const entity = bot.entities[id];
        if (
          !entity?.isValid ||
          resolvedIds.has(id) ||
          entity.position.distanceTo(bot.entity.position) >= policy.combat.evade_safe_range
        )
          encounterThreats.delete(id);
      }
      if (encounterThreats.size) policy.beginEncounter();
      else if (policy.snapshot().encounter) {
        policy.constrain(null);
        transition(policy.endEncounter());
      }
      const escapeEntry = failedEscapeEntry(contacts.map(({ id }) => id));
      for (const contact of contacts) {
        const hit = perception.recentAttack(contact.id);
        if (hit === null || hit === answeredAttacks.get(contact.id)) continue;
        for (const kind of ["fight", "hide", "evade"] as const) {
          if (kind === "evade" && escapeEntry) continue;
          const scope = responseScope(bot, () => policy.effective, kind, kind === "fight" ? contact.id : undefined);
          driver.answered.forget(scope.capability, scope.scope);
        }
      }
      const blocked = answeredResponseEntries(bot, () => policy.effective, driver);
      if (escapeEntry) blocked.set("evade", escapeEntry.id);
      const observedFacts = observeCombatDecision(bot, {
        perception,
        resolvedIds,
        attackerIds,
        survival: driver,
        policy: policy.combat,
        food: policy.food,
        unreachableIds: context.unreachableIds,
        blockedResponses: new Set(blocked.keys()),
      });
      const facts = {
        ...observedFacts,
        contacts: observedFacts.contacts.filter((contact) => !policy.hostileReflexHeld(contact.name)),
      };
      const purpose = { kind: "automatic", quarry: policy.quarry } as const;
      const selected = decideCombatResponse(facts, purpose);
      const unseen = contacts.filter((contact) => {
        const hit = perception.recentAttack(contact.id);
        return hit !== null && hit !== answeredAttacks.get(contact.id) &&
          !facts.contacts.some((seen) => seen.id === contact.id);
      });
      const directive: HostileResponse | Extract<ReturnType<typeof decideCombatResponse>, { kind: "none" | "constrained" }> =
        (selected.kind === "none" || selected.kind === "constrained") && unseen.length
          ? policy.combat.retreat && !facts.answered.has("evade")
            ? { kind: "evade", threats: unseen, safeRange: policy.combat.evade_safe_range, reason: "unseen_attack" }
            : { kind: "constrained", reason: "[COMBAT_CONSTRAINED] An unseen attacker caused damage; retreat is prohibited or has already failed." }
          : selected;
      const prepareShield = policy.combat.shield && !holdsShield(bot) &&
        !bot.usingHeldItem && !bot.currentWindow && bot.inventory.items().some((item) => item.name === "shield") &&
        Object.values(bot.entities).some((entity) => isHostile(entity) &&
          !policy.hostileReflexHeld(entity.name ?? "hostile") &&
          entity.position.distanceTo(bot.entity.position) < HOSTILE_OBSERVATION_RANGE);
      if (!prepareShield && !facts.contacts.length && directive.kind === "none" && !incomingFireball(bot, 16)) return null;
      const entries = new Map(blocked);
      for (const contact of facts.contacts) {
        const entry = facts.answeredFights.get(contact.id);
        if (entry !== undefined) entries.set("fight", entry);
      }
      if (facts.fireball) {
        const scope = responseScope(bot, () => policy.effective, "deflect", facts.fireball.id);
        const entry = driver.answered.find(scope.capability, scope.scope);
        if (entry) entries.set("deflect", entry.id);
      }

      const settling = policy.settling;
      const combatOwnsBody = controller.activeEngagement()?.kind === "mob";
      const returningThroughLull = directive.kind === "fight" && facts.contacts.some((contact) =>
        contact.id === directive.targetId && contact.ranged && !contact.inReach) &&
        fortressReturnCanResume(bot, perception, policy.combat);
      if (!settling && !combatOwnsBody) policy.constrain(directive.kind === "constrained" ? directive.reason : null);
      return {
        kind: "observed",
        danger: {
          directive,
          purpose,
          prepareShield,
          facts,
          settling,
          combatOwnsBody,
          returningThroughLull,
          entries: [...entries].map(([response, entry]) => ({ response, entry })),
        },
        evidence: {
          unseenAttackers: unseen.map((contact) => contact.id),
          threats: facts.contacts.map((contact) => ({
            id: contact.id,
            name: contact.name,
            cell: bot.entities[contact.id]?.position.floored().toString() ?? null,
            relationship: { ...contact.relationship },
            confirmedAttacker: attackerIds.has(contact.id),
          })),
          fireball: facts.fireball ? { ...facts.fireball, position: { ...facts.fireball.position } } : null,
        },
      };
    },
    decisionFacts: ({ facts, directive, purpose, prepareShield, settling, combatOwnsBody, returningThroughLull, entries }): Facts => ({
      selection: combatDecisionEvidence(facts, purpose, directive),
      prepareShield,
      settling,
      combatOwnsBody,
      returningThroughLull,
      entries: entries.map((entry) => ({ ...entry })),
    }),
    decide: (observed): ResponseDecision<HostileResponse | ShieldPreparation> => {
      if (observed.returningThroughLull && !observed.settling && !observed.combatOwnsBody)
        return { kind: "handled", by: "fortress_return" };
      if (observed.prepareShield && observed.directive.kind === "none" && !observed.settling && !observed.combatOwnsBody)
        return { kind: "respond", response: { kind: "prepare_shield" }, name: "prepare_shield",
          reason: "Equip an available shield before nearby hostiles require a guard." };
      return decideHostileReflex(observed);
    },
    facts: (response) =>
      response.kind === "prepare_shield"
        ? { capability: "combat.prepare_shield", response: "prepare_shield", scope: "off-hand",
            facts: () => ({ offHand: bot.inventory.slots[OFF_HAND_SLOT]?.name ?? null,
              shields: bot.inventory.items().filter((item) => item.name === "shield").map((item) => item.slot) }),
            permissions: () => ({ shield: policy.combat.shield }) }
        : responseScope(bot, () => policy.effective, response.kind, "targetId" in response ? response.targetId : undefined),
    act: async (directive, signal): Promise<HostileSettlement | ShieldPrepared> => {
      if (directive.kind === "prepare_shield") {
        let error: string | null = null;
        try {
          signal.throwIfAborted();
          if (policy.combat.shield && !bot.usingHeldItem && !bot.currentWindow) {
            const shield = bot.inventory.items().find((item) => item.name === "shield");
            if (shield && await ensureOffHandShield(bot, shield) && !holdsShield(bot))
              error = "Shield equip did not settle in the off-hand.";
          }
        } catch (cause) {
          error = message(cause);
        }
        return { kind: "shield_prepared", equipped: holdsShield(bot), error };
      }
      for (const threat of directive.threats) {
        const sequence = perception.recentAttack(threat.id);
        if (sequence !== null) answeredAttacks.set(threat.id, sequence);
      }
      activeResponse = directive.kind;
      responseRevision = policy.snapshot().revision;
      policy.observeResponse({
        kind: directive.kind,
        revision: responseRevision,
        reason: directive.kind === "fight" ? "Permitted response to hostile contact." : directive.reason,
      });
      const healthBefore = bot.health;
      const responseStart = bot.entity.position.clone();
      const death: {
        value: {
          position: EncounterEvidence["finalPosition"];
          health: number;
          distances: Map<number, number>;
        } | null;
      } = { value: null };
      const captureDeath = () => {
        death.value ??= {
          position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
          health: bot.health,
          distances: new Map(
            Object.values(bot.entities).map((entity) => [entity.id, entity.position.distanceTo(bot.entity.position)]),
          ),
        };
      };
      const answeredAttackers = new Set(
        directive.threats.filter((threat) => attackerIds.has(threat.id)).map((threat) => threat.id),
      );
      const preserveNewAttack: BotEvents["entityHurt"] = (entity, source) => {
        if (entity.id === bot.entity.id && source) answeredAttackers.delete(source.id);
      };
      bot.on("death", captureDeath);
      if (directive.kind === "evade") bot.on("entityHurt", preserveNewAttack);
      try {
        let settlement: HostileSettlement;
        try {
          signal.throwIfAborted();
          await prepareBotForMovement(bot, navigation);
          signal.throwIfAborted();
          const physical = await executeHostileResponse(
            bot,
            navigation,
            controller,
            directive,
            context,
            healthBefore,
            signal,
          );
          settlement = completeResponse(physical, signal);
        } catch (cause) {
          settlement = abandonedEvidence(bot, directive, healthBefore, cause, signal);
        }
        const evidence = settlement.evidence;
        const atDeath = death.value;
        if (atDeath)
          return {
            ...settlement,
            kind: "bot_died",
            reason: "The bot died during this response.",
            evidence: {
              ...evidence,
              healthAfter: atDeath.health,
              finalPosition: atDeath.position,
              finalDistances: evidence.threats.map((threat) => ({
                id: threat.id,
                distance:
                  atDeath.distances.get(threat.id) ??
                  Math.hypot(
                    threat.position.x - atDeath.position.x,
                    threat.position.y - atDeath.position.y,
                    threat.position.z - atDeath.position.z,
                  ),
              })),
            },
          };
        if (signal.aborted && settlement.kind !== "failed")
          return { ...settlement, kind: "cancelled", reason: message(signal.reason) };
        for (const id of evidence.killedTargetIds) {
          resolvedIds.add(id);
          attackerIds.delete(id);
        }
        if (settlement.physical?.response === "evade" && settlement.physical.result.kind === "separated")
          for (const id of answeredAttackers) attackerIds.delete(id);
        if (settlement.physical?.response === "evade") {
          const evade = settlement.physical;
          if (evade.result.kind === "exhausted" && evade.searchExhausted &&
            bot.entity.position.distanceTo(responseStart) < 1.5) {
            const ids = evade.threats.map(({ id }) => id);
            failedEscape = {
              at: bot.entity.position.clone(), tick: perception.tick, ids: new Set(ids),
              attempts: unalteredEscape(ids) ? failedEscape!.attempts + 1 : 1,
            };
          } else failedEscape = null;
        }
        return settlement;
      } finally {
        bot.off("death", captureDeath);
        bot.off("entityHurt", preserveNewAttack);
        activeResponse = null;
        policy.observeResponse(null);
      }
    },
    continuation: (outcome) => outcome.kind === "shield_prepared" ? { kind: "resume" } : responseContinuation(outcome),
    failure: (outcome) => outcome.kind === "shield_prepared" ? (outcome.error ? { kind: "equip_failed", why: outcome.error } : null) : responseFailure(outcome),
    describe: (outcome) => outcome.kind === "shield_prepared" ? { kind: outcome.kind, equipped: outcome.equipped, error: outcome.error } : describeResponse(outcome),
  });

  return {
    threats: context,
    activeResponse: () => activeResponse,
    [Symbol.asyncDispose]: () =>
      (closing ??= (async () => {
        unsubscribePolicy();
        bot.off("death", resetPolicy);
        bot.off("game", dimensionChanged);
        bot.off("entityHurt", freshAttack);
        bot.off("entityGone", forgetDeparted);
        await registration[Symbol.asyncDispose]();
        await controller.stop("hostile contact observer closed");
      })()),
  };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function abandonedEvidence(
  bot: Bot,
  directive: HostileResponse,
  healthBefore: number,
  cause: unknown,
  signal: AbortSignal,
): HostileSettlement {
  return {
    response: directive.kind,
    kind: signal.aborted && cause === signal.reason ? "cancelled" : "failed",
    reason: message(cause),
    physical: null,
    evidence: {
      ...encounterBaseline(bot, directive, healthBefore),
      killedTargetIds: [],
      attacks: 0,
      combatStyles: [],
      weaponsUsed: [],
      shieldRaisedSwings: 0,
      projectileGuards: 0,
      explosions: 0,
    },
  };
}
