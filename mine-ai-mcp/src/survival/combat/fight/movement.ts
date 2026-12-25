import {
  anyGoal,
  createMovements,
  type Goal,
  setSneaking,
  SupportedPositionHold,
} from "../../../navigation/index.js";
import { hasExposedBody } from "../../../world/entity-visibility.js";
import type { CombatOutcome } from "../contract.js";
import { isThreat } from "../../perception/combat/threats.js";
import { permittedCombatItems } from "../../policy/combat/permissions.js";
import { bowApproachGoal } from "../../positioning/combat/bow-approach.js";
import { COMBAT_APPROACH_RADIUS, CombatPosition } from "../../positioning/combat/position.js";
import { aimPoint, facing } from "../../weapons/aim.js";
import {
  canMeleeTarget,
  combatItemsForTarget,
  hasMeleeKnockbackRoom,
  meleeApproachGoal,
} from "../../weapons/melee.js";
import { retreatFromCreepers } from "./creeper-retreat.js";

import type { FightScene } from "./scene.js";
import type { FightWeapons } from "./weapons.js";
import { defendWhileRetreating } from "../../weapons/retreat-melee.js";
import { meleeDistance, waitingForDescendingCube, MELEE_RANGE } from "../../perception/combat/reach.js";
import { isRangedAttacker } from "../../perception/combat/observations.js";
import { selectRangedLoadout } from "../../weapons/equipment.js";
import { GUARDED_STRIDE_TICKS, guardedStrideTarget, safeGuardedStride } from "./guard-stride.js";
import { fortressReturnTarget } from "../../state/fortress-return.js";

export class FightMovement {
  readonly footing: SupportedPositionHold;
  crouchingOnMagma = false;
  constructor(
    readonly scene: FightScene,
    readonly weapons: FightWeapons,
    readonly protectFooting: () => Promise<void> = () => weapons.maintainGuard(),
  ) {
    this.footing = new SupportedPositionHold(scene.bot, scene.navigation.world);
  }
  observeFooting() {
    if (this.scene.footingRecovery.active) return;
    if (this.scene.footingRecovery.needed) {
      this.footing.release();
      return;
    }
    this.footing.tick();
    if (!this.footing.active) return;
    const magma = this.scene.bot.blockAt(this.scene.bot.entity.position.offset(0, -0.01, 0))?.name === "magma_block";
    if (magma || this.crouchingOnMagma) setSneaking(this.scene.bot, magma);
    this.crouchingOnMagma = magma;
  }
  readonly volleyStop = {
    reason: "ranged volley needs combat facing",
    when: () => {
      if (!this.weapons.volleyActive()) return false;
      const defence = this.weapons.projectileDefence();
      return meleeDistance(this.scene.bot, this.scene.target) <= MELEE_RANGE ||
        (defence ? !defence.aligned : !facing(this.scene.bot, this.scene.target));
    },
  };
  readonly recoverFooting = () =>
    this.scene.execution.run("recover_footing", async () => {
      this.footing.release();
      try {
        if ((await this.scene.footingRecovery.recover(this.scene.signal, this.protectFooting)) === "failed")
          throw new Error("Footing recovery could not establish a safe landing.");
        const loadout = this.weapons.currentLoadout();
        await this.weapons.equip(loadout);
        if (loadout.kind === "melee") this.weapons.weaponReadyAt = this.scene.elapsedTicks + loadout.cooldownTicks;
      } finally {
        this.weapons.itemUse.invalidateShield();
        this.footing.start();
      }
      const loadout = this.weapons.currentLoadout();
      if (loadout.kind === "melee" && loadout.shield) await this.weapons.itemUse.raiseShield();
    });
  async advanceUnderGuard(): Promise<boolean> {
    const { bot, navigation, signal } = this.scene;
    const loadout = this.weapons.currentLoadout();
    const returning = fortressReturnTarget(bot);
    if ((!returning && this.scene.movement !== "pursue") || this.scene.position.plan || this.scene.holdsGround ||
      this.scene.heightLimitedTarget || this.scene.footingRecovery.needed || !bot.entity.onGround ||
      !loadout.shield ||
      this.scene.perception.read().some((contact) => contact.meleeImminent) ||
      meleeDistance(bot, this.scene.target) <= MELEE_RANGE) return false;
    if (returning) {
      const distance = Math.hypot(bot.entity.position.x - returning.x - 0.5, bot.entity.position.z - returning.z - 0.5);
      if (distance <= 2 || this.scene.boundaryDecision.kind !== "fight") return false;
    } else if (!this.weapons.itemUse.shieldRaised) return false;
    const defence = this.weapons.projectileDefence();
    if (!defence?.projectiles.length) return false;
    const target = returning ? { ...returning, x: returning.x + 0.5, z: returning.z + 0.5 } : this.scene.target.position;
    const choice = guardedStrideTarget(bot, navigation.world, target, defence.facing);
    if (!choice || (!returning && choice.exposedMoving === choice.exposedAtRest && loadout.kind === "bow" &&
      this.weapons.hasClearShot())) return false;
    return this.scene.execution.run("guard", async () => {
      const from = bot.entity.position.clone();
      this.footing.release();
      try {
        await bot.lookAt(defence.facing, true);
        if (returning) await this.weapons.raiseGuard();
        if (!this.weapons.itemUse.shieldRaised) return false;
        await navigation.steer({
          maximumTicks: GUARDED_STRIDE_TICKS,
          signal,
          arrived: () => Math.hypot(bot.entity.position.x - choice.target.x, bot.entity.position.z - choice.target.z) < 0.18,
          target: () => {
            if (this.scene.settled() || !bot.entity.onGround || this.scene.footingRecovery.needed ||
              this.weapons.guardNeedsReplacement() || this.scene.perception.read().some((contact) => contact.meleeImminent) ||
              canMeleeTarget(bot, this.scene.target)) return null;
            if (returning && !fortressReturnTarget(bot)) return null;
            const current = this.weapons.projectileDefence();
            return safeGuardedStride(bot, navigation.world, choice.target, current?.facing ?? defence.facing) ? choice.target : null;
          },
        });
      } finally {
        this.footing.start();
      }
      const moved = Math.hypot(bot.entity.position.x - from.x, bot.entity.position.z - from.z);
      if (moved >= 0.18) {
        this.scene.projectileGuards++;
        if (!bot.entity.position.floored().equals(from.floored()))
          this.scene.execution.progress.milestone("route_step", bot.entity.position.floored().toString());
      }
      this.scene.reportDecision({ kind: "response", evidence: {
        boundary: "projectile_guard", stage: "stride_completed", projectileIds: defence.projectiles.map(({ entity }) => entity.id),
        exposedAtRest: choice.exposedAtRest, exposedMoving: choice.exposedMoving, distanceMoved: moved,
        ...(returning && { route: "fortress_return", waypoint: { ...returning } }),
      } });
      return moved >= 0.18;
    });
  }
  readonly approachGoal = (beganOutsideContact: boolean): Goal => {
    const melee = meleeApproachGoal(this.scene.bot, this.scene.target.id, this.scene.navigation.world);
    const permitted = permittedCombatItems(
      combatItemsForTarget(this.scene.bot, this.scene.target),
      this.scene.policy.combat,
    );
    if (
      !beganOutsideContact ||
      !isRangedAttacker(this.scene.target) ||
      !selectRangedLoadout(permitted) ||
      this.weapons.meleeOutpacesDraw()
    )
      return melee;
    return anyGoal([
      melee,
      bowApproachGoal(this.scene.bot, this.scene.target.id, () => aimPoint(this.scene.bot, this.scene.target)),
    ]);
  };
  readonly approach = async (
    guarded: boolean,
    stopWhen: {
      readonly reason: string;
      readonly when: () => boolean;
    } | null,
  ): Promise<string | null> =>
    this.scene.execution.run("approach", async () => {
      if (guarded) await this.weapons.raiseGuard();
      else if (this.weapons.itemUse.shieldRaised) this.weapons.itemUse.lowerShield();
      if (this.scene.settled()) return null;
      await this.footing.stop();
      const stop = new AbortController();
      const beganOutsideContact = !canMeleeTarget(this.scene.bot, this.scene.target);
      const watch = () => {
        if (this.scene.footingRecovery.needed) {
          stop.abort("external impulse requires footing recovery");
          return;
        }
        const defence = this.weapons.currentLoadout().shield ? this.weapons.projectileDefence() : null;
        if (defence && (defence.imminent || !defence.aligned || !guarded)) {
          if (!stop.signal.aborted) this.scene.reportDecision({ kind: "response", evidence: {
            boundary: "projectile_guard", stage: "stop_requested",
            projectileIds: defence.projectiles.map(({ entity }) => entity.id),
            windingUpIds: defence.windingUp.map((entity) => entity.id),
            impactInTicks: defence.projectiles.map(({ impactInTicks }) => impactInTicks),
            coversAll: defence.coversAll, aligned: defence.aligned,
          } });
          stop.abort("incoming projectile needs combat facing");
          if (this.weapons.itemUse.shieldRaised)
            void this.scene.bot.lookAt(defence.facing, true).catch((error: unknown) => {
              this.scene.responseRequired.abort(error);
            });
        } else if (this.weapons.guardNeedsReplacement()) stop.abort("broken shield needs replacement");
        else if (stopWhen?.when()) stop.abort(stopWhen.reason);
        else if (
          meleeDistance(this.scene.bot, this.scene.target) <= MELEE_RANGE &&
          hasExposedBody(this.scene.bot, this.scene.target) &&
          (beganOutsideContact ||
            hasMeleeKnockbackRoom(
              this.scene.navigation.world,
              this.scene.bot.entity.position,
              this.scene.target.position,
            ))
        )
          stop.abort("target entered melee reach");
        else if (this.weapons.contact()) stop.abort("another hostile entered melee reach");
        else if (
          waitingForDescendingCube(this.scene.bot, this.scene.target) &&
          hasMeleeKnockbackRoom(this.scene.navigation.world, this.scene.bot.entity.position, this.scene.target.position)
        )
          stop.abort("cube is descending above melee stance");
        else if (this.weapons.currentLoadout().kind === "bow" && this.weapons.hasClearShot())
          stop.abort("target now calls for the carried bow with a clear shot");
      };
      let handsUsed = false;
      const stopObserving = this.scene.navigation.onEvent((event) => {
        if (event.kind === "step_phase" && ["breaking", "placing", "activating"].includes(event.phase))
          handsUsed = true;
      });
      this.scene.bot.on("physicsTick", watch);
      try {
        watch();
        const route = await this.scene.navigation.navigate({
          movements: createMovements(this.scene.bot, {
            allowSprinting: !guarded,
            allowDigging: beganOutsideContact && this.scene.policy.combat.terrain.dig,
            scaffolding:
              beganOutsideContact && !isRangedAttacker(this.scene.target) && this.scene.policy.combat.terrain.place,
            maximumDrop: isRangedAttacker(this.scene.target) ? 1 : undefined,
          }),
          goal: this.approachGoal(beganOutsideContact),
          signal: this.scene.signal,
          stopSignal: stop.signal,
          stepField: null,
          searchLimits: { maximumRadius: COMBAT_APPROACH_RADIUS },
        });
        if (stop.signal.aborted) return null;
        return route.status === "stopped" ? route.reason : null;
      } finally {
        this.scene.bot.off("physicsTick", watch);
        stopObserving();
        if (handsUsed || !this.scene.bot.usingHeldItem) this.weapons.itemUse.invalidateShield();
        this.footing.start();
      }
    });
  readonly approachRoof = async (opening: Parameters<CombatPosition["approachRoof"]>[0]) =>
    this.scene.execution.run("approach", async () => {
      const stop = new AbortController();
      const provoking = opening().kind === "provoke";
      const watch = () => {
        if (this.scene.settled()) stop.abort("engagement ended");
        else if (this.scene.footingRecovery.needed) stop.abort("external impulse requires footing recovery");
        else if (this.weapons.guardNeedsReplacement()) stop.abort("broken shield needs replacement");
        else if (this.weapons.contact()) stop.abort("another hostile entered melee reach");
        else if (provoking && this.scene.roofTargetHostile()) stop.abort("the selected enderman became hostile");
        else if (
          isThreat(this.scene.bot, this.scene.target, this.scene.perception) &&
          canMeleeTarget(this.scene.bot, this.scene.target)
        )
          stop.abort("attacker entered melee reach");
      };
      this.scene.bot.on("physicsTick", watch);
      try {
        if (this.weapons.currentLoadout().shield) await this.weapons.raiseGuard();
        watch();
        if (stop.signal.aborted) return { kind: "interrupted" } as const;
        const planned = await this.scene.position.approachRoof(opening, this.scene.signal, this.footing, stop.signal);
        if (stop.signal.aborted) return { kind: "interrupted" } as const;
        if (planned.kind !== "ready") return planned;
        const stopped = await this.scene.position.move(planned.plan.cell, this.scene.signal, this.footing, stop.signal);
        if (stop.signal.aborted) return { kind: "interrupted" } as const;
        return stopped ? ({ kind: "unreachable", reason: stopped } as const) : planned;
      } finally {
        this.scene.bot.off("physicsTick", watch);
        if (!this.scene.bot.usingHeldItem) this.weapons.itemUse.invalidateShield();
      }
    });
  readonly retreat = async (): Promise<CombatOutcome | null> => {
    if (!this.scene.policy.combat.retreat)
      return {
        ...this.scene.result("capability_blocked"),
        reason: "policy",
        observation: "[COMBAT_CONSTRAINED] Combat retreat is prohibited.",
      };
    this.weapons.itemUse.lowerShield();
    await this.footing.stop();
    let clearance: Awaited<ReturnType<typeof retreatFromCreepers>>;
    const scene = this.scene;
    using defence = defendWhileRetreating(scene.bot, {
      attackerIds: scene.perception.attackerIds,
      resolvedIds: scene.dead,
      unreachableIds: new Set<number>(),
      get policy() { return scene.policy.combat; },
    }, scene.signal);
    try {
      clearance = await scene.execution.run("withdraw", () => retreatFromCreepers(scene.bot, scene.signal,
        () => scene.bot.health <= 0 || scene.footingRecovery.needed,
        { clearance: scene.perception.creeperClearance, tick: () => scene.perception.tick, dead: scene.perception.resolvedIds }));
    } finally {
      const evidence = defence.evidence();
      scene.attacks += evidence.attacks;
      if (evidence.attacks) scene.stylesUsed.add("melee");
      for (const weapon of evidence.weaponsUsed) scene.weaponsUsed.add(weapon);
      scene.reportDecision({ kind: "response", evidence: { boundary: "creeper_retreat", ...evidence } });
      this.footing.start();
    }
    scene.reportDecision({ kind: "response", evidence: { boundary: "blast_escape", result: clearance } });
    return null;
  };
  readonly positionEffect = async <T>(
    effect: (signal: AbortSignal) => Promise<T>,
  ): Promise<
    | {
        readonly kind: "completed";
        readonly value: T;
      }
    | {
        readonly kind: "interrupted";
      }
  > => {
    const impulse = new AbortController();
    const watch = () => {
      if (impulse.signal.aborted) return;
      const defence = this.weapons.currentLoadout().shield ? this.weapons.projectileDefence() : null;
      if (defence?.imminent) {
        this.scene.reportDecision({ kind: "response", evidence: {
          boundary: "projectile_guard", stage: "position_stop_requested",
          projectileIds: defence.projectiles.map(({ entity }) => entity.id),
          impactInTicks: defence.projectiles.map(({ impactInTicks }) => impactInTicks),
          coversAll: defence.coversAll, aligned: defence.aligned,
        } });
        impulse.abort("Incoming projectile interrupted the combat position effect.");
        this.scene.navigation.releaseForTakeover("Projectile guard is taking the combat body.");
        return;
      }
      if (!this.scene.footingRecovery.needed) return;
      impulse.abort("External impulse interrupted the combat position effect.");
      this.scene.navigation.releaseForTakeover("Combat footing recovery is taking the airborne body.");
    };
    this.scene.bot.on("physicsTick", watch);
    try {
      watch();
      if (impulse.signal.aborted) return { kind: "interrupted" };
      const value = await effect(AbortSignal.any([this.scene.signal, impulse.signal]));
      return impulse.signal.aborted ? { kind: "interrupted" } : { kind: "completed", value };
    } catch (cause) {
      this.scene.signal.throwIfAborted();
      if (!impulse.signal.aborted) throw cause;
      return { kind: "interrupted" };
    } finally {
      this.scene.bot.off("physicsTick", watch);
    }
  };
}
