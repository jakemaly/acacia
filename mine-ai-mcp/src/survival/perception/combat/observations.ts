import type { Bot, BotEvents } from "mineflayer";
import { entityDimensions } from "../../../world/entity-dimensions.js";
import { hasExposedBody } from "../../../world/entity-visibility.js";
import type { PositionThreat } from "./exposure.js";
import { bowDrawAimedAtBot, isDrawingBow } from "./attention.js";
import { incomingBlazeProjectiles, isIncomingBlazeProjectile } from "./blaze-projectiles.js";
import { readProjectileSpawn } from "./projectile-spawn.js";
import { isCreeper, CreeperClearance } from "./creepers.js";
import { canBeBystander, isHostile } from "./threats.js";
import { trackArrowFlights } from "./arrow-flight.js";
import { bowDrawHeldOnBot, bowReleaseInTicks, trackBowDraws } from "./bow-timing.js";
import { trackMountedEntities } from "../../../world/mounted-entities.js";
import { trackFireResistance } from "./fire-resistance-effect.js";
type Entity = Parameters<Bot["attack"]>[0];
const RANGED_SPECIES = new Set(["blaze"]);
const BLAZE_CHARGING_FLAG = 1;
const BLAZE_MELEE_RANGE = 2;
export const SHIELD_READY_TICKS = 5;

const BLAZE_CHARGE_TICKS = 60;
function hasBow(entity: Entity): boolean {
  return entity.heldItem?.name === "bow";
}

function blazeCharged(bot: Bot, entity: Entity): boolean | null {
  const index = bot.registry.entitiesByName.blaze?.metadataKeys?.indexOf("flags") ?? -1;
  const flags: unknown = index >= 0 ? entity.metadata?.[index] : undefined;
  return typeof flags === "number" ? (flags & BLAZE_CHARGING_FLAG) !== 0 : null;
}

export function isRangedAttacker(entity: Entity): boolean {
  return hasBow(entity) || RANGED_SPECIES.has(entity.name ?? "");
}

const MELEE_REACH = 3;
const MOB_CLOSING_SPEED = 0.25;
const MELEE_CLOSING_ALLOWANCE = Math.ceil(SHIELD_READY_TICKS * MOB_CLOSING_SPEED);

export function meleeImminent(bot: Bot, entity: Entity): boolean {
  if (!isHostile(entity) || canBeBystander(bot, entity) || isCreeper(entity)) return false;
  if (isRangedAttacker(entity) || hasBow(entity)) return false;
  if (entity.position.distanceTo(bot.entity.position) > MELEE_REACH + MELEE_CLOSING_ALLOWANCE) return false;
  return hasExposedBody(bot, entity);
}

export function isWindingUpAtBot(bot: Bot, entity: Entity): boolean {
  if (hasBow(entity)) return bowDrawAimedAtBot(bot, entity) || bowDrawHeldOnBot(bot, entity);
  return isWindingUp(bot, entity);
}


export function isWindingUp(bot: Bot, entity: Entity): boolean {
  if (hasBow(entity)) {
    return isDrawingBow(bot, entity);
  }
  if (entity.name === "blaze") {
    if (entity.position.distanceTo(bot.entity.position) <= BLAZE_MELEE_RANGE) return false;
    return blazeCharged(bot, entity) === true;
  }
  return false;
}

export function positionThreat(bot: Bot, entity: Entity): PositionThreat {
  const projectile = entity.name === "blaze" || entity.heldItem?.name === "bow" || entity.heldItem?.name === "crossbow";
  const unmodelled = [
    "creeper",
    "ghast",
    "vex",
    "evoker",
    "guardian",
    "elder_guardian",
    "wither",
    "ender_dragon",
    "shulker",
    "witch",
  ].includes(entity.name ?? "");
  return {
    id: entity.id,
    position: entity.position.clone(),
    ...entityDimensions(bot, entity),
    attack: unmodelled ? "unmodelled" : projectile ? "projectile" : "melee",
  };
}

export interface ObservedThreat extends PositionThreat {
  readonly entity: Entity;
  readonly distance: number;
  readonly bearing: number;
  readonly visible: boolean;
  readonly windingUp: boolean;
  readonly firstShotInTicks: number | null;
  readonly lastSeenTick: number | null;
  readonly lastShotTick: number | null;
  readonly phase: "winding_up" | "shot_observed" | "unknown";
  readonly meleeImminent: boolean;
  readonly hasHitUs: boolean;
}

export class CombatPerception implements Disposable {
  readonly creeperClearance: CreeperClearance;
  get tick(): number { return this.#tick; }
  readonly resolvedIds = new Set<number>();
  readonly attackerIds = new Set<number>();
  readonly #recentAttacks = new Map<number, { tick: number; sequence: number }>();
  #attackSequence = 0;
  readonly #owners = new Map<number, number>();
  readonly #lastSeen = new Map<number, number>();
  readonly #lastShot = new Map<number, number>();
  readonly #charges = new Map<number, { entity: Entity; charged: boolean | null; startedAt: number | null }>();
  #tick = 0;
  #snapshot: readonly ObservedThreat[] | null = null;
  #incoming: Entity[] | null = null;
  readonly #listeners = new DisposableStack();

  constructor(readonly bot: Bot) {
    this.#listeners.use(trackMountedEntities(bot));
    this.#listeners.use(trackFireResistance(bot));
    this.creeperClearance = new CreeperClearance(bot);
    const invalidate = () => {
      this.#snapshot = null;
      this.#incoming = null;
    };
    const tick = () => {
      this.#tick++;
      invalidate();
      for (const [id, owner] of this.#owners) {
        const projectile = bot.entities[id];
        if (projectile && isIncomingBlazeProjectile(bot, projectile)) this.attackerIds.add(owner);
      }
    };
    const hurt: BotEvents["entityHurt"] = (entity, source) => {
      if (isHostile(source)) {
        if (entity.id === bot.entity.id) {
          this.attackerIds.add(source.id);
          this.#recentAttacks.set(source.id, { tick: this.#tick, sequence: ++this.#attackSequence });
        }
        else if (source.name === "enderman") this.attackerIds.delete(source.id);
      }
      invalidate();
    };
    const gone: BotEvents["entityGone"] = (entity) => {
      for (const set of [this.resolvedIds, this.attackerIds]) set.delete(entity.id);
      this.#recentAttacks.delete(entity.id);
      this.#owners.delete(entity.id);
      this.#lastSeen.delete(entity.id);
      this.#lastShot.delete(entity.id);
      this.#charges.delete(entity.id);
      invalidate();
    };
    const dead: BotEvents["entityDead"] = (entity) => {
      this.resolvedIds.add(entity.id);
      this.#recentAttacks.delete(entity.id);
      this.creeperClearance.resolve(entity.id);
      invalidate();
    };
    const shot = (packet: unknown) => {
      const spawn = readProjectileSpawn(bot, packet);
      if (!spawn) return;
      if (spawn.ownerId !== null) {
        this.#owners.set(spawn.projectileId, spawn.ownerId);
        this.#lastShot.set(spawn.ownerId, this.#tick);
      }
      bot.entities[spawn.projectileId]?.velocity.update(spawn.velocity);
      invalidate();
    };
    bot.on("physicsTick", tick);
    this.#listeners.defer(() => bot.off("physicsTick", tick));
    bot.on("entitySpawn", invalidate);
    this.#listeners.defer(() => bot.off("entitySpawn", invalidate));
    bot.on("entityHurt", hurt);
    this.#listeners.defer(() => bot.off("entityHurt", hurt));
    bot.on("entityGone", gone);
    this.#listeners.defer(() => bot.off("entityGone", gone));
    bot.on("entityDead", dead);
    this.#listeners.defer(() => bot.off("entityDead", dead));
    const explosion = (packet: unknown) => this.creeperClearance.exploded(packet, this.#tick);
    bot._client.on("explosion", explosion);
    this.#listeners.defer(() => bot._client.off("explosion", explosion));
    const respawn = () => { this.creeperClearance.reset(); this.#recentAttacks.clear(); };
    bot.on("respawn", respawn);
    this.#listeners.defer(() => bot.off("respawn", respawn));
    bot._client.on("spawn_entity", shot);
    this.#listeners.defer(() => bot._client.off("spawn_entity", shot));
    this.#listeners.use(trackArrowFlights(bot));
    this.#listeners.use(trackBowDraws(bot));
  }

  incoming(): readonly Entity[] {
    return (this.#incoming ??= incomingBlazeProjectiles(this.bot));
  }

  recentAttack(id: number): number | null {
    const hit = this.#recentAttacks.get(id);
    return hit && this.#tick - hit.tick <= 40 ? hit.sequence : null;
  }

  private firstShotInTicks(entity: Entity): number | null {
    if (entity.name !== "blaze") return bowReleaseInTicks(this.bot, entity);
    const charged = blazeCharged(this.bot, entity);
    const previous = this.#charges.get(entity.id);
    const startedAt =
      charged !== true || previous?.entity !== entity
        ? null
        : previous.charged === false
          ? this.#tick
          : previous.startedAt;
    this.#charges.set(entity.id, { entity, charged, startedAt });
    return startedAt === null ? null : Math.max(0, BLAZE_CHARGE_TICKS - (this.#tick - startedAt));
  }

  read(): readonly ObservedThreat[] {
    return (this.#snapshot ??= Object.values(this.bot.entities)
      .filter(
        (entity) =>
          entity.isValid &&
          !this.resolvedIds.has(entity.id) &&
          (entity.position.distanceTo(this.bot.entity.position) <= 32 ||
            this.attackerIds.has(entity.id) ||
            bowDrawAimedAtBot(this.bot, entity)) &&
          entity.id !== this.bot.entity.id &&
          entity.name !== "small_fireball",
      )
      .map((entity): ObservedThreat => {
        let seen: boolean | null = null;
        const visible = () => {
          seen ??= hasExposedBody(this.bot, entity);
          if (seen) this.#lastSeen.set(entity.id, this.#tick);
          return seen;
        };
        const offset = entity.position.minus(this.bot.entity.position);
        const angle = Math.atan2(-offset.x, -offset.z) - this.bot.entity.yaw;
        const windingUp = isWindingUp(this.bot, entity);
        const lastShotTick = this.#lastShot.get(entity.id) ?? null;
        const seenTick = () => {
          visible();
          return this.#lastSeen.get(entity.id) ?? null;
        };
        return {
          ...positionThreat(this.bot, entity),
          entity,
          get visible() {
            return visible();
          },
          windingUp,
          firstShotInTicks: this.firstShotInTicks(entity),
          distance: offset.norm(),
          bearing: Math.atan2(Math.sin(angle), Math.cos(angle)),
          get lastSeenTick() {
            return seenTick();
          },
          lastShotTick,
          meleeImminent: meleeImminent(this.bot, entity),
          phase: windingUp ? "winding_up" : lastShotTick === this.#tick ? "shot_observed" : "unknown",
          hasHitUs: this.attackerIds.has(entity.id),
        };
      }));
  }

  [Symbol.dispose](): void {
    this.#listeners.dispose();
  }
}
