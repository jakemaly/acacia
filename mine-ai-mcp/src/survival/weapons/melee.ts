import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { HORIZONTAL_TICKS_PER_BLOCK, hasSupportedCorridor, type Goal, type WorldView } from "../../navigation/index.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import { obstaclesOf, worldViewRaycaster } from "../../navigation/world/line-of-sight.js";
import type { Position3 } from "../../utils/index.js";
import { STANDING_EYE_HEIGHT, observedEyeHeight } from "../../world/block-visibility.js";
import { entityDimensions } from "../../world/entity-dimensions.js";
import { exposedBodyFrom } from "../../world/entity-geometry.js";
import { hasExposedBody } from "../../world/entity-visibility.js";
import { canBeBystander, isHostile } from "../perception/combat/threats.js";
import { readCombatItems } from "./equipment.js";
import { MELEE_RANGE, airborneCube, distanceToBody, meleeDistance } from "../perception/combat/reach.js";

type Entity = Parameters<Bot["attack"]>[0];

export function canMeleeTarget(bot: Bot, entity: Entity): boolean {
  return meleeDistance(bot, entity) <= MELEE_RANGE && hasExposedBody(bot, entity);
}


export function meleeApproachGoal(bot: Bot, targetId: number, world: WorldView): Goal {
  const rays = worldViewRaycaster((x, y, z) => obstaclesOf(world.blockAt(x, y, z)));
  return {
    resolve(observation) {
      const entity = bot.entities[targetId];
      if (!entity?.isValid) return { kind: "invalid", observation: `Entity ${targetId} is not currently observed.` };
      const body = { position: entity.position.clone(), ...entityDimensions(bot, entity) };
      if (body.position.y > observation.position.y && airborneCube(bot, entity))
        body.position.y = observation.position.y;
      const current = navigationFeet(observation.position, observation.stance === "supported");
      const eyeHeight = observedEyeHeight(bot.entity);
      const positionAt = (feet: Position3) =>
        feet.x === current.x && feet.y === current.y && feet.z === current.z
          ? observation.position
          : { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 };
      const distanceAt = (feet: Position3) => {
        const position = positionAt(feet);
        return distanceToBody(position, body, position === observation.position ? eyeHeight : STANDING_EYE_HEIGHT);
      };
      return {
        kind: "active",
        revision: `melee:${targetId}:${body.position}:${body.width}:${body.height}:${current.x},${current.y},${current.z}:${distanceAt(current) <= MELEE_RANGE}`,
        isSatisfied: (node) => {
          if (distanceAt(node.feet) > MELEE_RANGE) return false;
          const position = positionAt(node.feet);
          const eye = new Vec3(position.x, position.y, position.z).offset(
            0,
            position === observation.position ? eyeHeight : STANDING_EYE_HEIGHT,
            0,
          );
          return (
            exposedBodyFrom(rays, eye, body) &&
            (!isHostile(entity) || hasMeleeKnockbackRoom(world, position, body.position))
          );
        },
        heuristic: (node) => Math.max(0, distanceAt(node.feet) - MELEE_RANGE) * HORIZONTAL_TICKS_PER_BLOCK,
      };
    },
  };
}

export function hasMeleeKnockbackRoom(world: WorldView, position: Position3, attacker: Position3): boolean {
  const dx = position.x - attacker.x;
  const dz = position.z - attacker.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.01) return false;
  return hasSupportedCorridor(world, position, { x: (dx / distance) * 3, y: 0, z: (dz / distance) * 3 });
}

export function atLavaShore(world: Pick<WorldView, "blockAt">, position: Position3): boolean {
  const x = Math.floor(position.x);
  const y = Math.floor(position.y);
  const z = Math.floor(position.z);
  for (let dx = -3; dx <= 3; dx++)
    for (let dz = -3; dz <= 3; dz++)
      for (const dy of [-1, 0]) {
        const block = world.blockAt(x + dx, y + dy, z + dz);
        if (block.kind === "loaded" && block.traits.liquid === "lava") return true;
      }
  return false;
}

export function quarryDownAtLavaShore(world: Pick<WorldView, "blockAt">, ground: Position3, quarry: Position3): boolean {
  return quarry.y < ground.y - LAVA_SHORE_DESCENT && atLavaShore(world, quarry);
}
const LAVA_SHORE_DESCENT = 4;

export function combatItemsForTarget(bot: Bot, target: Entity) {
  const carried = readCombatItems(bot);
  return hasSweepBystander(bot, target) ? carried.filter((item) => !item.name.endsWith("_sword")) : carried;
}

export function hasSweepBystander(bot: Bot, target: Entity): boolean {
  const feet = bot.entity.position;
  return Object.values(bot.entities).some((entity) => {
    if (entity.id === target.id || entity.id === bot.entity.id || !canBeBystander(bot, entity)) return false;
    const halfWidth = entity.width / 2;
    const dx = Math.max(0, Math.abs(entity.position.x - feet.x) - halfWidth);
    const dz = Math.max(0, Math.abs(entity.position.z - feet.z) - halfWidth);
    const dy = Math.max(0, entity.position.y - feet.y, feet.y - entity.position.y - entity.height);
    return Math.hypot(dx, dy, dz) <= MELEE_RANGE;
  });
}
