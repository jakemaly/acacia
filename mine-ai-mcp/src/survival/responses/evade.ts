import { encounterBaseline, type EvadeResponseResult } from "./encounter.js";
import type { Bot } from "mineflayer";
import { createMovements, safeFromEntitiesGoal, type NavigationRuntime } from "../../navigation/index.js";
import { hasStrideClearance, strideCandidates } from "../../navigation/execution/supported-stride.js";
import { isHeadPassable, isPassable, isSafeSupport, navigationFeet } from "../../navigation/world/block-geometry.js";
import type { Position3 } from "../../utils/index.js";
import type { ResponseContext } from "../perception/combat/context.js";
import { incomingShieldProjectiles } from "../perception/combat/shield-projectiles.js";
import { observeExposedAvoidanceContact } from "../perception/combat/threats.js";
import { permittedCombatItems } from "../policy/combat/permissions.js";
import { creeperEscape, creeperEscapeAdmits } from "../policy/combat/tactics.js";
import type { HostileDirective } from "../policy/combat/response.js";
import { combatItemsForTarget } from "../weapons/melee.js";
import {
  guardRetreatProjectiles,
  RETREAT_PROJECTILE_ALLOWANCE,
  retreatGuardLimit,
} from "../weapons/projectile-guard.js";
import { defendWhileRetreating } from "../weapons/retreat-melee.js";
import { equipCombatLoadout, readCombatItems, selectMeleeLoadout } from "../weapons/equipment.js";
const EVADE_ARRIVAL_MARGIN = 8;
const CLOSING_AHEAD_RANGE = 3;
const CLOSING_AHEAD_COSINE = Math.cos((60 * Math.PI) / 180);
const CLOSING_AHEAD_SPEED = 0.1;
const APPROACH_TICKS = 3;
const APPROACH_SPEED = 0.05;
const WITHDRAW_TICKS = 14;
const WITHDRAW_DISTANCE = 1.35;

function clearance(position: Position3, threats: readonly Position3[]): number {
  return Math.min(...threats.map((threat) =>
    Math.hypot(threat.x - position.x, threat.y - position.y, threat.z - position.z)));
}

export function withdrawalTarget(world: NavigationRuntime["world"], from: Position3, threats: readonly Position3[]) {
  if (threats.length === 0) return null;
  let target: Position3 | null = null;
  let best = clearance(from, threats) + 0.45;
  for (const position of strideCandidates(from, WITHDRAW_DISTANCE)) {
    const distance = clearance(position, threats);
    const midway = { x: (from.x + position.x) / 2, y: position.y, z: (from.z + position.z) / 2 };
    if (distance <= best || clearance(midway, threats) < clearance(from, threats) ||
      !hasStrideClearance(world, from, position)) continue;
    best = distance;
    target = position;
  }
  return target;
}

export function threatClosingAhead(
  position: { readonly x: number; readonly z: number },
  velocity: { readonly x: number; readonly z: number },
  threats: readonly {
    readonly id: number;
    readonly position: { readonly x: number; readonly z: number };
    readonly earlier: { readonly x: number; readonly z: number } | null;
  }[],
): number | null {
  const speed = Math.hypot(velocity.x, velocity.z);
  if (speed < CLOSING_AHEAD_SPEED) return null;
  let nearest: { id: number; distance: number } | null = null;
  for (const threat of threats) {
    if (threat.earlier === null) continue;
    const dx = threat.position.x - position.x, dz = threat.position.z - position.z;
    const distance = Math.hypot(dx, dz);
    if (distance > CLOSING_AHEAD_RANGE || distance === 0) continue;
    const towardBody =
      ((threat.earlier.x - threat.position.x) * dx + (threat.earlier.z - threat.position.z) * dz) /
      (distance * APPROACH_TICKS);
    if (towardBody > APPROACH_SPEED) continue;
    if ((dx * velocity.x + dz * velocity.z) / (distance * speed) < CLOSING_AHEAD_COSINE) continue;
    if (!nearest || distance < nearest.distance) nearest = { id: threat.id, distance };
  }
  return nearest?.id ?? null;
}
export async function evade(
  bot: Bot,
  navigation: NavigationRuntime,
  request: Extract<HostileDirective, { kind: "evade" }>,
  context: ResponseContext,
  healthBefore: number,
  signal: AbortSignal,
): Promise<EvadeResponseResult> {
  const threats = new Map(request.threats.map((threat) => [threat.id, threat]));
  const dead = new Set<number>();
  using budget = context.survival.budgets.attempt({
    name: "evade",
    scope: `cell:${bot.entity.position.floored()}`,
    unit: "milliseconds",
    limit: context.policy.evade_timeout_ms,
    measure: Date.now,
    exhaustion:
      "Return observed separation or an exhausted escape; route changes and projectile guards cannot renew it.",
  });
  let projectileGuards = 0;
  let explosions = 0;
  const explosion = () => { explosions++; };
  const escapeRequired = () => {
    const { perception } = context;
    const creepers = perception.creeperClearance.observe(perception.tick, perception.resolvedIds);
    const escape = creeperEscape({ creepers, clearancePending: perception.creeperClearance.pending, stationaryCommitment: true });
    if (escape) perception.creeperClearance.require(creepers.filter(threat => creeperEscapeAdmits(escape).includes(threat.id)));
    return escape !== null;
  };
  let guardStop: string | null = null;
  let withdrawals = 0;
  let searchExhausted = false;
  const replannedFor: number[] = [];
  const target = request.threats.map((threat) => bot.entities[threat.id]).find((entity) => entity?.isValid);
  const carried = target ? combatItemsForTarget(bot, target) : readCombatItems(bot);
  await equipCombatLoadout(bot, selectMeleeLoadout(permittedCombatItems(carried, context.policy)),
    { tolerateShieldFailure: true, signal });
  signal.throwIfAborted();
  using defence = defendWhileRetreating(bot, context, signal);
  const impact = request.reason === "unseen_attack"
    ? { id: -1, position: bot.entity.position.clone() }
    : null;
  const visible = (id: number) => context.perception.read().find((entry) => entry.id === id)?.visible === true;
  const positions = () => (
    [...threats.values()].filter((threat) => !impact || visible(threat.id))
      .map(({ id, position }) => ({ id, position })).concat(impact ? [impact] : [])
  );
  const makeGoal = () => safeFromEntitiesGoal(positions(), request.safeRange + EVADE_ARRIVAL_MARGIN);
  let goal = makeGoal();
  const trails = new Map<number, { readonly x: number; readonly z: number }[]>();
  const observe = () => {
    if (signal.aborted) return;
    for (const [id, threat] of threats) {
      const entity = bot.entities[id];
      if (!entity?.isValid) continue;
      threats.set(id, {
        ...threat,
        position: { ...entity.position },
        distance: entity.position.distanceTo(bot.entity.position),
      });
      const trail = trails.get(id) ?? [];
      trail.push({ x: entity.position.x, z: entity.position.z });
      if (trail.length > APPROACH_TICKS + 1) trail.shift();
      trails.set(id, trail);
    }
    for (const threat of observeExposedAvoidanceContact(bot, context)) {
      if (dead.has(threat.id) || threats.has(threat.id)) continue;
      threats.set(threat.id, threat);
    }
    goal = makeGoal();
  };
  const resolved = (entity: Bot["entity"]) => {
    dead.add(entity.id);
    trails.delete(entity.id);
    if (threats.delete(entity.id)) goal = makeGoal();
  };
  bot.on("entityDead", resolved);
  bot.on("physicsTick", observe);
  bot._client.on("explosion", explosion);
  const observeEvidence = () => {
    const melee = defence.evidence();
    return {
      ...encounterBaseline(bot, { ...request, threats: [...threats.values()] }, healthBefore),
      response: "evade" as const,
      ...melee,
      combatStyles: melee.attacks > 0 ? ["melee" as const] : [],
      shieldRaisedSwings: 0,
      projectileGuards,
      explosions,
      replannedFor: [...replannedFor],
      withdrawals,
      searchExhausted,
    };
  };
  try {
    observe();
    let route: Awaited<ReturnType<NavigationRuntime["navigate"]>>;
    const rerouted = new Set<number>();
    for (;;) {
      const routeStart = bot.entity.position.floored();
      const incoming = new AbortController();
      const closing = new AbortController();
      const observeClosing = () => {
        const live = [...threats.values()].filter((threat) => bot.entities[threat.id]?.isValid);
        for (const id of rerouted)
          if (!live.some((threat) => threat.id === id && threat.distance <= CLOSING_AHEAD_RANGE + 2)) rerouted.delete(id);
        const ahead = threatClosingAhead(
          bot.entity.position,
          bot.entity.velocity,
          live
            .filter((threat) => !rerouted.has(threat.id))
            .map((threat) => {
              const trail = trails.get(threat.id) ?? [];
              const earlier = trail.length > APPROACH_TICKS ? trail[0]! : null;
              return { id: threat.id, position: threat.position, earlier };
            }),
        );
        if (ahead === null || closing.signal.aborted) return;
        rerouted.add(ahead);
        replannedFor.push(ahead);
        closing.abort(`Hostile #${ahead} closed on the route ahead.`);
      };
      const observeProjectile = () => {
        if (
          (context.policy?.shield ?? true) &&
          !escapeRequired() &&
          !retreatGuardLimit(bot, context.policy) &&
          incomingShieldProjectiles(bot, RETREAT_PROJECTILE_ALLOWANCE).length > 0
        )
          incoming.abort("Incoming projectile requires a settled shield guard.");
      };
      bot.on("physicsTick", observeProjectile);
      bot.on("physicsTick", observeClosing);
      try {
        observeProjectile();
        route =
          incoming.signal.aborted && bot.entity.onGround
            ? { status: "stopped", reason: String(incoming.signal.reason), elapsedMs: 0 }
            : await navigation.navigate({
                movements: createMovements(bot, {
                  allowParkour: false,
                  allowDigging: context.policy?.terrain.dig,
                  requireHarvestTool: true,
                  scaffolding: context.policy?.terrain.place,
                }),
                goal: { resolve: (observation) => goal.resolve(observation) },
                signal,
                stopSignal: AbortSignal.any([incoming.signal, closing.signal]),
                timeoutMs: Math.max(1, budget.remaining),
                searchLimits: { primaryTimeoutMs: 500, failureTimeoutMs: 500, maximumRadius: 48 },
              });
      } finally {
        bot.off("physicsTick", observeProjectile);
        bot.off("physicsTick", observeClosing);
      }
      observe();
      searchExhausted = route.status === "stopped" &&
        (route.failureKind === "no_path" || route.failureKind === "search_limit");
      const stillContact = encounterBaseline(
        bot,
        { ...request, threats: [...threats.values()] },
        healthBefore,
      ).finalDistances.some((entry) => entry.distance < request.safeRange) ||
        (impact !== null && bot.entity.position.distanceTo(impact.position) < request.safeRange);
      if (
        !signal.aborted &&
        route.status === "completed" &&
        stillContact &&
        !bot.entity.position.floored().equals(routeStart) &&
        !budget.exhausted
      )
        continue;
      if (!signal.aborted && !incoming.signal.aborted && closing.signal.aborted && !budget.exhausted) continue;
      if (searchExhausted && stillContact && !signal.aborted && !incoming.signal.aborted &&
        budget.remaining >= WITHDRAW_TICKS * 50 && withdrawals < 2 && bot.entity.onGround) {
        const from = bot.entity.position.clone();
        const seen = positions().map(({ position }) => position);
        const target = withdrawalTarget(navigation.world, from, seen);
        if (target) {
          withdrawals++;
          await navigation.steer({
            signal,
            maximumTicks: WITHDRAW_TICKS,
            target: () => {
              observeProjectile();
              const at = bot.entity.position;
              const current = positions().map(({ position }) => position);
              return !incoming.signal.aborted && bot.entity.onGround && hasStrideClearance(navigation.world, at, target) &&
                clearance(target, current) >= clearance(at, current) - 0.1
                ? target : null;
            },
            arrived: () => Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z) <= 0.3,
          });
          if (!incoming.signal.aborted && clearance(bot.entity.position, seen) >= clearance(from, seen) + 0.35 &&
            !budget.exhausted) continue;
        }
      }
      if (signal.aborted || !incoming.signal.aborted || budget.exhausted) break;
      projectileGuards++;
      const guard = await guardRetreatProjectiles(
        bot,
        navigation,
        signal,
        Date.now() + budget.remaining,
        context.policy,
        escapeRequired,
      );
      if (guard.kind === "stopped") {
        guardStop = guard.reason;
        break;
      }
      if (budget.exhausted) break;
    }
    observe();
    const common = observeEvidence();
    const separated = common.finalDistances.every((entry) => entry.distance >= request.safeRange) &&
      (!impact || (bot.entity.position.distanceTo(impact.position) >= request.safeRange &&
        [...threats.keys()].every(visible)));
    if (separated) {
      const at = navigationFeet(bot.entity.position, bot.entity.onGround);
      if (
        route.status === "completed" ||
        (bot.entity.onGround &&
          isSafeSupport(navigation.world.blockAt(at.x, at.y - 1, at.z)) &&
          isPassable(navigation.world.blockAt(at.x, at.y, at.z)) &&
          isHeadPassable(navigation.world.blockAt(at.x, at.y + 1, at.z)))
      )
        return { ...common, result: { kind: "separated" } };
    }
    return {
      ...common,
      result: {
        kind: "exhausted",
        reason:
          guardStop ??
          (route.status === "stopped"
            ? `Emergency evade stopped without settled safe separation: ${route.reason}.`
            : "Emergency evade completed without observing the requested separation."),
      },
    };
  } catch (cause) {
    return {
      ...observeEvidence(),
      result: { kind: "failed", reason: cause instanceof Error ? cause.message : String(cause) },
    };
  } finally {
    bot.off("physicsTick", observe);
    bot.off("entityDead", resolved);
    bot._client.off("explosion", explosion);
  }
}
