import type { Bot } from "mineflayer";
import { type NavigationRuntime } from "../../navigation/index.js";
import { bowDrawAimedAtBot } from "../perception/combat/attention.js";
import { defendsOnContact, inDefensiveContact } from "../perception/combat/contact.js";
import { decideFightMovement, outmatchesInGroups } from "../policy/combat/decision.js";
import { recoveryHealth, needsCombatRecovery } from "../policy/combat/health.js";
import type { HostileDirective, HostileResponse } from "../policy/combat/response.js";
import { deflectFireball } from "../responses/deflect.js";
import { evade } from "../responses/evade.js";
import { hideInPlace } from "../responses/hide.js";
import { contextPolicy, type ResponseContext } from "../perception/combat/context.js";
import type { CombatController, CombatOutcome } from "./contract.js";
import {
  type FightResponseResult,
  type HostileResponseResult,
} from "./response-result.js";
import { responseScope } from "../responses/scopes/response.js";
import { creeperEscape } from "../policy/combat/tactics.js";
import { losingGroupNearby } from "../perception/combat/losing-group.js";
import { HOSTILE_CONTACT_RANGE, isThreat } from "../perception/combat/threats.js";
import { encounterBaseline, type DeflectResponseResult, type HideResponseResult } from "../responses/encounter.js";
import { isRangedAttacker } from "../perception/combat/observations.js";
import { fortressReturnCanResume } from "./return-guard.js";

type Entity = Parameters<Bot["attack"]>[0];
function nextGroupTarget(
  bot: Bot,
  request: Extract<HostileDirective, { kind: "fight" }>,
  context: ResponseContext,
  fought: ReadonlySet<number>,
): Entity | null {
  const policy = contextPolicy(context)().combat;
  if (policy.engagement === "defend_only" || needsCombatRecovery(bot.health, policy.engage_min_health)) return null;
  return (
    request.threats
      .map((threat) => ({ threat, entity: bot.entities[threat.id] }))
      .filter(({ threat, entity }) =>
        threat.distance <= HOSTILE_CONTACT_RANGE || context.attackerIds.has(threat.id) ||
        (entity !== undefined && bowDrawAimedAtBot(bot, entity)))
      .map(({ entity }) => entity)
      .filter(
        (entity): entity is Entity =>
          entity !== undefined &&
          !fought.has(entity.id) &&
          !defendsOnContact(entity) &&
          isThreat(bot, entity, context) &&
          entity.position.distanceTo(bot.entity.position) < policy.evade_safe_range,
      )
      .sort(
        (left, right) =>
          left.position.distanceTo(bot.entity.position) - right.position.distanceTo(bot.entity.position),
      )[0] ?? null
  );
}

async function fight(
  bot: Bot,
  controller: CombatController,
  request: Extract<HostileDirective, { kind: "fight" }>,
  context: ResponseContext,
  healthBefore: number,
  signal: AbortSignal,
): Promise<FightResponseResult> {
  const policyRevision = controller.policy.snapshot().revision;
  const contact = (entity: (typeof bot.entities)[number] | undefined) =>
    entity !== undefined && entity.isValid && defendsOnContact(entity) && inDefensiveContact(bot, entity);
  const killedTargetIds: number[] = [];
  const totals = { attacks: 0, shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0 };
  const styles = new Set<CombatOutcome["stylesUsed"][number]>();
  const weapons = new Set<string>();
  let targetId = request.targetId;
  let settled: FightResponseResult["result"];
  const fought = new Set<number>();
  for (;;) {
    fought.add(targetId);
    const contactEnded = new AbortController();
    const target = bot.entities[targetId];
    const otherContactRemains = () =>
      request.threats.some(({ id }) => id !== targetId && contact(bot.entities[id]));
    const defendedInReach =
      controller.policy.combat.engagement === "defend_only" && target !== undefined && inDefensiveContact(bot, target);
    const observeContact = () => {
      const { perception } = context;
      const creepers = perception.creeperClearance.observe(perception.tick, perception.resolvedIds);
      if (creeperEscape({ creepers, clearancePending: perception.creeperClearance.pending, stationaryCommitment: false })) return;
      if (target?.isValid && isRangedAttacker(target) && !inDefensiveContact(bot, target) && !otherContactRemains() &&
        fortressReturnCanResume(bot, perception, controller.policy.combat)) {
        contactEnded.abort("Ranged contact has a lull for the verified fortress exit.");
        return;
      }
      if (target?.isValid && (defendsOnContact(target) || defendedInReach) && !inDefensiveContact(bot, target) && !otherContactRemains())
        contactEnded.abort("Melee target left defensive reach.");
    };
    bot.on("physicsTick", observeContact);
    let result: CombatOutcome;
    try {
      const pending = controller.engage(
        targetId,
        AbortSignal.any([signal, contactEnded.signal]),
        decideFightMovement({
          policy: controller.policy.combat,
          health: bot.health,
          target: target ? { name: target.name ?? "unknown", defendsOnContact: defendsOnContact(target) } : null,
        }),
        { automaticDefense: true },
      );
      observeContact();
      result = await pending;
    } finally {
      bot.off("physicsTick", observeContact);
    }
    totals.attacks += result.attacks;
    totals.shieldRaisedSwings += result.shieldRaisedSwings;
    totals.projectileGuards += result.projectileGuards;
    totals.explosions += result.explosions;
    for (const style of result.stylesUsed) styles.add(style);
    for (const weapon of result.weaponsUsed) weapons.add(weapon);
    if (result.kind === "died") killedTargetIds.push(result.targetId);
    settled =
      result.kind === "cancelled" && contactEnded.signal.aborted && !signal.aborted
        ? { kind: "contact_ended" }
        : result.kind === "cancelled" && !signal.aborted && controller.policy.snapshot().revision === policyRevision
          ? { ...result, kind: "failed", observation: "Combat was cancelled without an aborted session signal." }
          : result;
    const next = settled.kind === "died" && !signal.aborted
      ? (request.threats.find(({ id }) => !fought.has(id) && contact(bot.entities[id])) ??
        nextGroupTarget(bot, request, context, fought))
      : undefined;
    if (!next || fortressReturnCanResume(bot, context.perception, controller.policy.combat)) break;
    targetId = next.id;
  }
  return {
    ...encounterBaseline(bot, request, healthBefore),
    attacks: totals.attacks,
    combatStyles: [...styles],
    weaponsUsed: [...weapons],
    shieldRaisedSwings: totals.shieldRaisedSwings,
    projectileGuards: totals.projectileGuards,
    explosions: totals.explosions,
    response: "fight",
    killedTargetIds,
    result: settled,
  };
}

async function hide(
  bot: Bot,
  request: Extract<HostileDirective, { kind: "hide" }>,
  context: ResponseContext,
  healthBefore: number,
  signal: AbortSignal,
): Promise<HideResponseResult> {
  const result = await hideInPlace(bot, {
    signal,
    threatContext: context,
    recoverTo: recoveryHealth(context.policy),
    maximumMs: context.policy.recovery_timeout_ms,
    ...(request.threats.some(({ name }) => outmatchesInGroups(name)) && { holdWhile: () => losingGroupNearby(bot, context) }),
  });
  return {
    ...encounterBaseline(bot, request, healthBefore),
    response: "hide",
    result,
    attacks: 0,
    combatStyles: [],
    weaponsUsed: [],
    shieldRaisedSwings: 0,
    projectileGuards: 0,
    explosions: 0,
    killedTargetIds: [],
  };
}

async function deflect(
  bot: Bot,
  request: Extract<HostileResponse, { kind: "deflect" }>,
  healthBefore: number,
  signal: AbortSignal,
): Promise<DeflectResponseResult> {
  let explosions = 0;
  const onExplosion = () => {
    explosions += 1;
  };
  bot._client.on("explosion", onExplosion);
  try {
    const result = await deflectFireball(bot, request.targetId, signal);
    return {
      ...encounterBaseline(bot, request, healthBefore),
      response: "deflect",
      result,
      attacks: result.attacks,
      killedTargetIds: [],
      combatStyles: result.attacks > 0 ? ["melee"] : [],
      weaponsUsed: result.attacks > 0 ? [bot.heldItem?.name ?? "hand"] : [],
      shieldRaisedSwings: 0,
      projectileGuards: 0,
      explosions,
    };
  } finally {
    bot._client.off("explosion", onExplosion);
  }
}

export async function executeHostileResponse(
  bot: Bot,
  navigation: NavigationRuntime,
  controller: CombatController,
  request: HostileResponse,
  context: ResponseContext,
  healthBefore: number,
  signal: AbortSignal,
): Promise<HostileResponseResult> {
  signal.throwIfAborted();
  switch (request.kind) {
    case "deflect":
      return deflect(bot, request, healthBefore, signal);
    case "fight":
      return fight(bot, controller, request, context, healthBefore, signal);
    case "hide":
      return hide(bot, request, context, healthBefore, signal);
    case "evade":
      return evade(bot, navigation, request, context, healthBefore, signal);
  }
}

export async function deflectWithinCombat(bot: Bot, targetId: number, context: ResponseContext, signal: AbortSignal) {
  const scope = responseScope(bot, contextPolicy(context), "deflect", targetId);
  const result = await deflectFireball(bot, targetId, signal);
  signal.throwIfAborted();
  if (result.kind === "unobserved")
    context.survival.answered.remember(scope, { kind: "deflection_unobserved", why: result.observation });
  return result;
}
