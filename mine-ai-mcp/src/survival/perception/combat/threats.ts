import type { Bot } from "mineflayer";
import { dayPhase } from "../../../world/daylight.js";
import { entityMetadata } from "../../../world/end-fight.js";
import { hasExposedBody } from "../../../world/entity-visibility.js";
import { type CombatContact } from "../../policy/combat/decision.js";
import type { HostileThreat } from "../../policy/combat/response.js";
import { bowDrawAimedAtBot, lookingAtBot } from "./attention.js";
import { type CombatPerception } from "./observations.js";

type Entity = Parameters<Bot["attack"]>[0];

export const HOSTILE_CONTACT_RANGE = 8;
export const HOSTILE_OBSERVATION_RANGE = 16;
const HOSTILE_KIND = "Hostile mobs";
const NEUTRAL_UNTIL_PROVOKED = new Set(["enderman", "zombified_piglin", "piglin"]);
export const SPIDER_PASSIVE_SKY_LIGHT = 12;

export interface HostileKnowledge {
  readonly perception?: Pick<CombatPerception, "read">;
  readonly resolvedIds: ReadonlySet<number>;
  readonly attackerIds: ReadonlySet<number>;
}

const NO_CONTEXT: HostileKnowledge = {
  resolvedIds: new Set(),
  attackerIds: new Set(),
};

export function isHostile(entity: Entity | undefined): entity is Entity {
  return entity?.kind === HOSTILE_KIND && entity.isValid;
}

function isAggressivePiglin(bot: Bot, entity: Entity): boolean {
  if (entity.name !== "piglin") return false;
  const index = bot.registry.entitiesByName["piglin"]?.metadataKeys?.indexOf("mob_flags") ?? -1;
  const flags: unknown = index >= 0 ? entity.metadata?.[index] : undefined;
  return typeof flags === "number" && (flags & 4) !== 0;
}
function angryEndermanLookingAtBot(bot: Bot, entity: Entity): boolean {
  return provokedEnderman(bot, entity) && lookingAtBot(bot, entity, 2.55);
}
function provokedEnderman(bot: Bot, entity: Entity): boolean {
  return entity.name === "enderman" && entityMetadata(bot, entity, "creepy") === true &&
    entityMetadata(bot, entity, "stared_at") === true;
}
export function isBystander(bot: Bot, entity: Entity): boolean {
  return canBeBystander(bot, entity) && !provokedEnderman(bot, entity);
}
function passiveInDaylight(bot: Bot, entity: Entity): boolean {
  if (entity.name !== "spider") return false;
  if (dayPhase(bot.time.timeOfDay) !== "day") return false;
  return (bot.blockAt(entity.position)?.skyLight ?? 0) >= SPIDER_PASSIVE_SKY_LIGHT;
}

export function canBeBystander(bot: Bot, entity: Entity): boolean {
  return (
    entity.isValid &&
    (entity.type === "player" ||
      entity.name === "armor_stand" ||
      entity.kind === "Passive mobs" ||
      NEUTRAL_UNTIL_PROVOKED.has(entity.name ?? "") ||
      passiveInDaylight(bot, entity))
  );
}

export function isThreat(
  bot: Bot,
  entity: Entity | undefined,
  context: Pick<HostileKnowledge, "resolvedIds" | "attackerIds">,
): entity is Entity {
  return hostileRelationship(bot, entity, context).defend;
}

export function hostileRelationship(
  bot: Bot,
  entity: Entity | undefined,
  context: Pick<HostileKnowledge, "resolvedIds" | "attackerIds">,
): CombatContact["relationship"] {
  if (!isHostile(entity) || context.resolvedIds.has(entity.id))
    return { avoid: false, defend: false, attention: "unknown" };
  if (context.attackerIds.has(entity.id)) return { avoid: true, defend: true, attention: "observed_attack" };
  if (angryEndermanLookingAtBot(bot, entity)) return { avoid: true, defend: true, attention: "inferred_head_gaze" };
  if (!canBeBystander(bot, entity)) return { avoid: true, defend: true, attention: "on_sight" };
  return { avoid: isAggressivePiglin(bot, entity), defend: false, attention: "unknown" };
}
export function shouldAvoidEntity(bot: Bot, entity: Entity | undefined, context: HostileKnowledge): entity is Entity {
  return hostileRelationship(bot, entity, context).avoid;
}

function exposed(bot: Bot, entity: Entity, context: HostileKnowledge): boolean {
  return context.perception
    ? context.perception.read().find((entry) => entry.id === entity.id)?.visible === true
    : hasExposedBody(bot, entity);
}

export function observeHostileContact(bot: Bot, context: HostileKnowledge = NO_CONTEXT): readonly HostileThreat[] {
  return describeContact(
    bot,
    Object.values(bot.entities).filter((entity) => isThreat(bot, entity, context)),
    context,
  );
}
function describeContact(bot: Bot, entities: readonly Entity[], context: HostileKnowledge): readonly HostileThreat[] {
  return entities
    .map((entity) => ({
      id: entity.id,
      name: entity.name ?? entity.displayName ?? "hostile",
      position: { x: entity.position.x, y: entity.position.y, z: entity.position.z },
      distance: entity.position.distanceTo(bot.entity.position),
    }))
    .filter(
      (threat) =>
        threat.distance <= HOSTILE_OBSERVATION_RANGE ||
        context.attackerIds.has(threat.id) ||
        bowDrawAimedAtBot(bot, bot.entities[threat.id]!),
    )
    .sort((left, right) => left.distance - right.distance || left.id - right.id);
}

export function observeExposedAvoidanceContact(bot: Bot, context: HostileKnowledge): readonly HostileThreat[] {
  return describeContact(
    bot,
    Object.values(bot.entities).filter((entity) => shouldAvoidEntity(bot, entity, context)),
    context,
  ).filter((threat) => {
    const entity = bot.entities[threat.id];
    return entity !== undefined && exposed(bot, entity, context);
  });
}

export function isHostileSpecies(bot: Pick<Bot, "registry">, mobName: string): boolean {
  return bot.registry.entitiesByName[mobName]?.category === HOSTILE_KIND;
}
