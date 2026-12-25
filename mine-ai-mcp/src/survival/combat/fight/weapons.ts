export const ARROW_RELEASE_GRACE_TICKS = 12;
export type GuardOutcome = "volley_finished" | "fight_ended" | "windup_limit" | "return_to_cover";
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { observedEyeHeight, STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { entityDimensions } from "../../../world/entity-dimensions.js";
import { exposedBodyFrom, nearestBodyPoint } from "../../../world/entity-geometry.js";
import { hasExposedBody } from "../../../world/entity-visibility.js";
import { arrowImpact, incomingShieldProjectiles } from "../../perception/combat/shield-projectiles.js";
import { arrowFlight } from "../../perception/combat/arrow-flight.js";
import { RETREAT_PROJECTILE_ALLOWANCE, retreatGuardLimit } from "../../weapons/projectile-guard.js";
import { observeProjectileDefence, shieldCoverage, shieldFacing } from "../../weapons/shield-facing.js";
import { isThreat } from "../../perception/combat/threats.js";
import { permittedCombatItems } from "../../policy/combat/permissions.js";
import { positionWorld } from "../../positioning/combat/geometry.js";
import { aimPoint } from "../../weapons/aim.js";
import {
  bowLaunchSpeed, bowTrajectory, clearBowTrajectory, firstBowContact, type BowTrajectory,
} from "../../positioning/combat/bow-trajectory.js";
import { assessBowWindow } from "../../weapons/bow-window.js";
import { CombatItemUse } from "../../weapons/item-use.js";
import {
  canMeleeTarget,
  combatItemsForTarget,
  hasMeleeKnockbackRoom,
  hasSweepBystander,
} from "../../weapons/melee.js";
import { isCreeper } from "../../perception/combat/creepers.js";
import type { FightScene } from "./scene.js";
import { meleeDistance, MELEE_RANGE } from "../../perception/combat/reach.js";
import { isRangedAttacker, isWindingUpAtBot, positionThreat } from "../../perception/combat/observations.js";
import {
  BOW_DRAW_TICKS,
  ensureOffHandShield,
  equipCombatLoadout,
  holdsShield,
  selectCombatLoadout,
  selectMeleeLoadout,
  selectRangedLoadout,
  type CombatLoadout,
} from "../../weapons/equipment.js";

type Entity = Parameters<Bot["attack"]>[0];
const SHORT_DRAW_TICKS = 12;
const SHORT_SHOT_RANGE = 10;
const GROUND_LIVESTOCK = new Set(["chicken", "cow", "mooshroom", "pig", "sheep"]);
export class FightWeapons {
  readonly itemUse: CombatItemUse;
  weaponReadyAt = 0;
  shieldRetryAt = 0;
  volleyTicksRemaining: number;
  private volleyTargetId: number;
  constructor(
    readonly scene: FightScene,
    readonly interruptions: { recoverFooting(): Promise<void>; returnToCover(): boolean },
  ) {
    this.itemUse = new CombatItemUse(scene.bot, (ticks) => this.holdFacing(ticks),
      (event) => scene.reportDecision({ kind: "response", evidence: { boundary: "item_use", ...event } }));
    this.volleyTargetId = scene.target.id;
    this.volleyTicksRemaining =
      (scene.perception.read().find((entry) => entry.id === scene.target.id)?.windingUp ?? false)
        ? ARROW_RELEASE_GRACE_TICKS
        : 0;
  }
  observeVolley() {
    if (this.volleyTargetId !== this.scene.target.id) {
      this.volleyTargetId = this.scene.target.id;
      this.volleyTicksRemaining = 0;
    }
    this.volleyTicksRemaining =
      (this.scene.perception.read().find((entry) => entry.id === this.scene.target.id)?.windingUp ?? false)
        ? ARROW_RELEASE_GRACE_TICKS
        : Math.max(0, this.volleyTicksRemaining - 1);
  }
  readonly contact = (): Entity | null => {
    const distance = canMeleeTarget(this.scene.bot, this.scene.target)
      ? Math.min(MELEE_RANGE, meleeDistance(this.scene.bot, this.scene.target)) : MELEE_RANGE;
    return (
      Object.values(this.scene.bot.entities)
        .filter(
          (entity) =>
            entity.id !== this.scene.target.id &&
            !this.scene.dead.has(entity.id) &&
            isThreat(this.scene.bot, entity, this.scene.perception) &&
            !isCreeper(entity) &&
            meleeDistance(this.scene.bot, entity) < distance,
        )
        .sort((a, b) => meleeDistance(this.scene.bot, a) - meleeDistance(this.scene.bot, b))
        .find((entity) => hasExposedBody(this.scene.bot, entity)) ?? null
    );
  };
  readonly face = async (entity = this.scene.target): Promise<void> => {
    await this.scene.bot.lookAt(aimPoint(this.scene.bot, entity), true);
    this.scene.signal.throwIfAborted();
  };
  readonly faceGuard = async (): Promise<void> => {
    await this.scene.bot.lookAt(shieldFacing(this.scene.bot, this.scene.target, this.scene.dead), true);
    this.scene.signal.throwIfAborted();
  };
  readonly projectileDefence = () => {
    const velocity = this.scene.bot.entity.velocity;
    const allowance = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) * 5;
    return observeProjectileDefence(this.scene.bot, allowance);
  };
  readonly aimGuardBeforeMovement = (): void => {
    if (!this.itemUse.shieldRaised || this.scene.signal.aborted || this.scene.footingRecovery.needed) return;
    const phase = this.scene.execution.snapshot(this.scene.attacks).phase;
    if (phase !== "guard" && phase !== "hold" && phase !== "swing" && phase !== "defend") return;
    const defence = this.projectileDefence();
    if (!defence) return;
    void this.scene.bot.lookAt(defence.facing, true).catch((error: unknown) => {
      this.scene.responseRequired.abort(error);
    });
  };
  readonly guardIncoming = async (): Promise<boolean> =>
    this.scene.execution.run("guard", async () => {
      this.scene.projectileGuards++;
      const initial = this.projectileDefence();
      if (initial) {
        await this.scene.bot.lookAt(initial.facing, true);
        this.scene.reportDecision({ kind: "response", evidence: {
          boundary: "projectile_guard", stage: "facing_applied",
          projectileIds: initial.projectiles.map(({ entity }) => entity.id),
          contacts: initial.projectiles.map(({ entity, contact, impactInTicks }) => ({ id: entity.id, contact: { x: contact.x, y: contact.y, z: contact.z }, impactInTicks })),
          heldProjectileId: initial.heldProjectileId, holdRemainingTicks: initial.holdRemainingTicks,
          windups: initial.windupForecasts.map(({ entity, releaseInTicks, impactInTicks }) => ({ id: entity.id, releaseInTicks, impactInTicks })),
          yaw: this.scene.bot.entity.yaw,
        } });
      }
      await this.raiseGuard();
      for (let tick = 0; tick < this.scene.policy.combat.volley_wait_ticks && !this.scene.settled(); tick++) {
        const guarded = this.itemUse.shieldRaised;
        await this.maintainGuard();
        if (guarded && !this.itemUse.shieldRaised) return true;
        if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
        const defence = this.projectileDefence();
        if (!defence || (!defence.imminent && defence.aligned)) {
          this.scene.reportDecision({ kind: "response", evidence: {
            boundary: "projectile_guard", stage: "guard_exited", reason: defence ? "aligned_guard_can_advance" : "no_exposed_threat",
            projectileIds: defence?.projectiles.map(({ entity }) => entity.id) ?? [],
            windingUpIds: defence?.windingUp.map((entity) => entity.id) ?? [],
          } });
          return true;
        }
        await this.scene.bot.lookAt(defence.facing, true);
        this.scene.signal.throwIfAborted();
        await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal);
      }
      return this.scene.settled();
    });
  readonly guardFinalVolley = async (): Promise<void> => {
    const pending = new Set(incomingShieldProjectiles(this.scene.bot, 2));
    if (!pending.size) return;
    await this.scene.execution.run("guard", async () => {
      this.scene.bot.clearControlStates();
      this.scene.reportDecision({ kind: "response", evidence: {
        boundary: "final_volley", stage: "started", projectileIds: [...pending].map((entity) => entity.id),
      } });
      while (pending.size) {
        await this.scene.responsiveness.checkpoint(this.scene.signal);
        this.scene.signal.throwIfAborted();
        await this.maintainGuard();
        if (!this.scene.policy.combat.shield || retreatGuardLimit(this.scene.bot, this.scene.policy.combat)) break;
        if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
        const defence = this.projectileDefence();
        const incoming = incomingShieldProjectiles(this.scene.bot, 2);
        for (const entity of pending)
          if (!incoming.includes(entity) && defence?.heldProjectileId !== entity.id) pending.delete(entity);
        const volley = incoming.filter((entity) => pending.has(entity));
        const held = defence && [...pending].some((entity) => entity.id === defence.heldProjectileId);
        if (!volley.length && !held) break;
        const { heading } = shieldCoverage(this.scene.bot.entity.position,
          volley.map((entity) => arrowImpact(this.scene.bot, entity, 2)?.position ?? arrowFlight(this.scene.bot, entity).position));
        await this.scene.bot.lookAt(held ? defence.facing : this.scene.bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0).plus(heading), true);
        this.scene.signal.throwIfAborted();
        await this.itemUse.raiseShield();
        await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal);
      }
      this.scene.reportDecision({ kind: "response", evidence: {
        boundary: "final_volley", stage: "ended", reason: pending.size ? "guard_unavailable" : "volley_clear",
      } });
    });
  };
  readonly holdFacing = async (ticks: number): Promise<void> => {
    for (let held = 0; held < ticks && !this.scene.settled(); held += 1) {
      await this.maintainGuard();
      if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
      if (this.interruptions.returnToCover()) break;
      if (this.itemUse.shieldRaised) await this.faceGuard();
      else await this.face();
      await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal);
    }
  };
  readonly equip = async (loadout: CombatLoadout) => {
    const previous = this.scene.bot.heldItem?.name ?? null;
    const shieldChanged = await equipCombatLoadout(this.scene.bot, loadout,
      { tolerateShieldFailure: true, signal: this.scene.signal });
    if (shieldChanged || previous !== (this.scene.bot.heldItem?.name ?? null)) {
      this.itemUse.invalidateShield();
      if (loadout.kind === "melee" && previous !== (this.scene.bot.heldItem?.name ?? null))
        this.weaponReadyAt = this.scene.elapsedTicks + loadout.cooldownTicks;
    }
  };
  readonly readyWeapon = () =>
    this.scene.execution.run(this.itemUse.shieldRaised ? "guard" : "hold", async () => {
      while (
        this.scene.elapsedTicks < this.weaponReadyAt &&
        !this.scene.settled() &&
        !this.interruptions.returnToCover()
      )
        await this.holdFacing(this.weaponReadyAt - this.scene.elapsedTicks);
    });
  readonly strike = (target: Entity, loadout: Extract<CombatLoadout, { kind: "melee" }>): boolean => {
    this.scene.signal.throwIfAborted();
    if (!this.scene.policy.combat.melee || this.scene.elapsedTicks < this.weaponReadyAt ||
      this.scene.bot.heldItem?.name !== loadout.weapon?.name ||
      this.scene.settled() || !target.isValid || this.scene.dead.has(target.id) ||
      !canMeleeTarget(this.scene.bot, target) ||
      (loadout.weapon?.name.endsWith("_sword") && hasSweepBystander(this.scene.bot, target))) return false;
    this.scene.bot.attack(target);
    this.scene.attacks++;
    this.weaponReadyAt = this.scene.elapsedTicks + loadout.cooldownTicks;
    this.scene.stylesUsed.add(loadout.shield ? "shielded_melee" : "melee");
    this.scene.weaponsUsed.add(loadout.weapon?.name ?? "hand");
    if (loadout.shield && holdsShield(this.scene.bot)) this.itemUse.activateShield();
    return true;
  };
  readonly bowWindow = (remainingDrawTicks: number) => {
    const firstBlazeShot = new Map<number, number>();
    for (const { id, entity, firstShotInTicks } of this.scene.perception.read())
      if (entity.name === "blaze" && firstShotInTicks !== null && firstShotInTicks > 0)
        firstBlazeShot.set(id, firstShotInTicks);
    const { target, bot } = this.scene;
    const uncertainVolley = target.name === "blaze" && this.volleyTargetId === target.id &&
      this.volleyTicksRemaining > 0 && !firstBlazeShot.has(target.id) && hasExposedBody(bot, target);
    return assessBowWindow(this.projectileDefence(), remainingDrawTicks, { uncertainVolley, firstBlazeShot });
  };
  private canShootShort(): boolean {
    return meleeDistance(this.scene.bot, this.scene.target) <= SHORT_SHOT_RANGE &&
      this.clearShot(this.scene.bot.entity.position, SHORT_DRAW_TICKS) !== null;
  }
  readonly guardRangedAttack = async (): Promise<GuardOutcome> =>
    this.scene.execution.run("guard", async () => {
      this.scene.projectileGuards += 1;
      let held = 0;
      await this.raiseGuard();
      return await this.itemUse.guardUntil<GuardOutcome>(() => {
        if (this.scene.settled()) return "fight_ended";
        if (this.interruptions.returnToCover()) return "return_to_cover";
        if (this.bowWindow(BOW_DRAW_TICKS).safe || (this.bowWindow(SHORT_DRAW_TICKS).safe && this.canShootShort())) {
          this.scene.execution.progress.volleyFinished();
          return "volley_finished";
        }
        return held++ >= this.scene.policy.combat.volley_wait_ticks ? "windup_limit" : null;
      });
    });
  readonly clearShot = (feet = this.scene.bot.entity.position, drawTicks = BOW_DRAW_TICKS, target = this.scene.target) => {
    const eye = feet.offset(0, observedEyeHeight(this.scene.bot.entity), 0);
    const trajectory = bowTrajectory(eye.offset(0, -0.1, 0), aimPoint(this.scene.bot, target), undefined, bowLaunchSpeed(drawTicks));
    return trajectory &&
      clearBowTrajectory(trajectory, (from, direction, distance) =>
        this.scene.bot.world.raycast(from, direction, distance),
      )
      ? trajectory
      : null;
  };
  readonly hasClearShot = (): boolean => this.clearShot() !== null;
  readonly aimBow = async (drawTicks = BOW_DRAW_TICKS): Promise<boolean> => {
    const trajectory = this.clearShot(this.scene.bot.entity.position, drawTicks);
    if (!trajectory) return false;
    const eye = this.scene.bot.entity.position.offset(0, observedEyeHeight(this.scene.bot.entity), 0);
    await this.scene.bot.lookAt(eye.plus(trajectory.velocity), true);
    this.scene.signal.throwIfAborted();
    return true;
  };
  private focusBowInterceptor(trajectory: BowTrajectory, drawTicks: number): boolean {
    const { bot, dead, perception, target } = this.scene;
    const bodies = Object.values(bot.entities).filter((entity) =>
      entity.id !== bot.entity.id && entity.isValid && !dead.has(entity.id) && !perception.resolvedIds.has(entity.id) &&
      entity.type !== "projectile" && entity.kind !== "Projectiles" && entity.name !== "item" && entity.name !== "experience_orb",
    ).map((entity) => ({ entity, position: entity.position, ...entityDimensions(bot, entity) }))
      .filter(({ width, height }) => Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0);
    const front = firstBowContact(bot.world, trajectory, bodies)?.entity;
    if (!front || front === target || front.name === "enderman" || !isThreat(bot, front, perception) ||
        (!perception.attackerIds.has(front.id) && !isWindingUpAtBot(bot, front))) return false;
    const direct = this.clearShot(bot.entity.position, drawTicks, front);
    if (!direct || firstBowContact(bot.world, direct, bodies)?.entity !== front) return false;
    this.scene.focus(front);
    return true;
  }
  readonly shoot = async (shield: Item | null): Promise<GuardOutcome | "shot" | "obstructed" | "melee_imminent" | "refocused"> =>
    this.scene.execution.run("shoot", async () => {
      if (shield && this.meleeOutpacesDraw()) return "melee_imminent";
      const clear = this.clearShot();
      if (!clear) return "obstructed";
      const windowAllows = (remaining: number, stage: string, drawTicks: number) => {
        if (!shield) return true;
        const window = this.bowWindow(remaining);
        if (stage !== "drawing" || !window.safe) this.scene.reportDecision({ kind: "response", evidence: {
          boundary: "bow_window", stage, drawTicks, remainingDrawTicks: remaining, ...window,
        } });
        return window.safe;
      };
      const drawTicks = shield && !this.bowWindow(BOW_DRAW_TICKS).safe &&
        this.bowWindow(SHORT_DRAW_TICKS).safe && this.canShootShort() ? SHORT_DRAW_TICKS : BOW_DRAW_TICKS;
      if (!windowAllows(drawTicks, "admission", drawTicks)) return this.guardRangedAttack();
      if (shield && this.scene.request.automaticDefense && this.scene.movement === "pursue" &&
          this.scene.target === this.scene.requestedTarget) {
        const trajectory = drawTicks === BOW_DRAW_TICKS ? clear : this.clearShot(this.scene.bot.entity.position, drawTicks);
        if (trajectory && this.focusBowInterceptor(trajectory, drawTicks)) return "refocused";
      }
      using draw = this.itemUse.drawBow();
      const release = async (drawn: number) => {
        if (!(await this.aimBow(drawn))) return "obstructed" as const;
        if (shield && this.meleeOutpacesDraw()) return "melee_imminent" as const;
        if (!windowAllows(0, "release", drawn)) return this.guardRangedAttack();
        draw.release();
        this.scene.attacks += 1;
        return "shot" as const;
      };
      for (let drawn = 0; drawn < drawTicks; drawn += 1) {
        if (this.interruptions.returnToCover()) return "return_to_cover";
        if (this.scene.settled()) {
          return "fight_ended";
        }
        if (shield && this.meleeOutpacesDraw()) return "melee_imminent";
        if (!windowAllows(drawTicks - drawn, "drawing", drawTicks)) {
          if (drawn >= SHORT_DRAW_TICKS && this.canShootShort() && this.bowWindow(0).safe) return await release(drawn);
          return await this.guardRangedAttack();
        }
        if (!(await this.aimBow(drawTicks))) return "obstructed";
        await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal);
      }
      this.scene.signal.throwIfAborted();
      if (this.scene.settled()) return "fight_ended";
      if (shield && this.meleeOutpacesDraw()) return "melee_imminent";
      return await release(drawTicks);
    });
  readonly defendContact = async (): Promise<boolean> => {
    if (!this.scene.policy.combat.melee) return false;
    const defender = this.contact();
    if (!defender) return false;
    return this.scene.execution.run("defend", async () => {
      const loadout = selectMeleeLoadout(
        permittedCombatItems(combatItemsForTarget(this.scene.bot, defender), this.scene.policy.combat),
      );
      await this.equip(loadout);
      if (loadout.shield) await this.raiseGuard();
      await this.readyWeapon();
      if (loadout.shield) await this.faceGuard();
      else await this.face(defender);
      if (
        this.scene.settled() ||
        !defender.isValid ||
        this.scene.dead.has(defender.id) ||
        !canMeleeTarget(this.scene.bot, defender)
      )
        return true;
      if (!this.strike(defender, loadout)) return true;
      await this.holdFacing(loadout.cooldownTicks);
      return true;
    });
  };
  readonly #available = () =>
    permittedCombatItems(combatItemsForTarget(this.scene.bot, this.scene.target), this.scene.policy.combat)
      .filter((item) => (this.scene.target.name !== "enderman" || item.name !== "bow") &&
        (item.name !== "shield" || holdsShield(this.scene.bot) || this.scene.elapsedTicks >= this.shieldRetryAt));
  readonly meleeOutpacesDraw = (): boolean =>
    this.scene.policy.combat.melee &&
    this.scene.policy.combat.shield &&
    !this.scene.position.plan &&
    this.scene.perception.read().some((threat) => threat.meleeImminent);
  readonly loadoutFrom = (feet: Vec3) => {
    const available = this.#available();
    if (this.scene.policy.combat.melee && this.scene.movement === "pursue" &&
        this.scene.target === this.scene.requestedTarget && GROUND_LIVESTOCK.has(this.scene.target.name ?? "")) {
      const melee = selectMeleeLoadout(available);
      if (melee.weapon) return melee;
    }
    if (this.scene.position.plan || this.scene.movement === "hold") {
      const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
      if (nearestBodyPoint(eye, positionThreat(this.scene.bot, this.scene.target)).distanceTo(eye) > MELEE_RANGE) {
        const ranged = selectRangedLoadout(available);
        if (ranged) return ranged;
      }
    }
    if (!this.scene.policy.combat.melee) {
      const ranged = selectRangedLoadout(available);
      if (ranged) return ranged;
    }
    if (feet.equals(this.scene.bot.entity.position) && canMeleeTarget(this.scene.bot, this.scene.target))
      return selectMeleeLoadout(available);
    if (isRangedAttacker(this.scene.target) && this.clearShot(feet)) {
      const ranged = selectRangedLoadout(available);
      if (ranged) return ranged;
    }
    return selectCombatLoadout(available, this.scene.target.position.minus(feet));
  };
  readonly currentLoadout = (): CombatLoadout => {
    const loadout = this.loadoutFrom(this.scene.bot.entity.position);
    if (loadout.kind !== "bow" || !loadout.shield || !this.meleeOutpacesDraw()) return loadout;
    const guarded = selectMeleeLoadout(this.#available());
    return guarded.weapon && guarded.shield ? guarded : loadout;
  };
  readonly maintainGuard = async (): Promise<void> => {
    if (!this.itemUse.shieldRaised || holdsShield(this.scene.bot)) return;
    this.itemUse.invalidateShield();
    this.scene.signal.throwIfAborted();
    await this.raiseGuard();
  };
  readonly guardNeedsReplacement = (): boolean =>
    this.itemUse.shieldRaised && !holdsShield(this.scene.bot) &&
    this.scene.policy.combat.shield && this.currentLoadout().shield !== null;
  readonly raiseGuard = async () => {
    if (!this.scene.policy.combat.shield) return;
    const shield = this.currentLoadout().shield;
    if (!shield || (this.itemUse.shieldRaised && holdsShield(this.scene.bot))) return;
    return this.scene.execution.run("guard", async () => {
      for (let attempts = 0; !holdsShield(this.scene.bot) && attempts < 3; attempts++) {
        try {
          if (await ensureOffHandShield(this.scene.bot, shield)) this.itemUse.invalidateShield();
        } catch {
          this.scene.signal.throwIfAborted();
          if (attempts < 2) await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal);
        }
      }
      this.scene.signal.throwIfAborted();
      if (!holdsShield(this.scene.bot)) this.shieldRetryAt = this.scene.elapsedTicks + 40;
      if (holdsShield(this.scene.bot)) await this.itemUse.raiseShield();
    });
  };
  readonly canAttackFrom = (feet: Vec3) => {
    if (this.loadoutFrom(feet).kind === "bow") return this.clearShot(feet) !== null;
    const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
    const threat = positionThreat(this.scene.bot, this.scene.target);
    return (
      nearestBodyPoint(eye, threat).distanceTo(eye) <= MELEE_RANGE &&
      exposedBodyFrom(positionWorld(this.scene.navigation.world), eye, threat) &&
      hasMeleeKnockbackRoom(this.scene.navigation.world, feet, this.scene.target.position)
    );
  };
  readonly projectileWithinStride = (): boolean =>
    incomingShieldProjectiles(this.scene.bot, RETREAT_PROJECTILE_ALLOWANCE).length > 0;
  readonly volleyActive = (): boolean => {
    if (incomingShieldProjectiles(this.scene.bot).length > 0) return true;
    const windingUp =
      this.scene.perception.read().find((entry) => entry.id === this.scene.target.id)?.windingUp ?? false;
    return (windingUp || this.volleyTicksRemaining > 0) && hasExposedBody(this.scene.bot, this.scene.target);
  };
}
