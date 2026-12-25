import type { Bot } from "mineflayer";
import { projectileReachesBody } from "./exposure.js";

type Entity = Parameters<Bot["attack"]>[0];

export function isIncomingBlazeProjectile(bot: Bot, projectile: Entity, movementAllowance = 0): boolean {
  if (projectile.name !== "small_fireball" || !projectile.isValid) return false;
  return projectileReachesBody(bot.world, projectile, {
    position: bot.entity.position,
    width: bot.entity.width + movementAllowance * 2,
    height: bot.entity.height,
  });
}

export function incomingBlazeProjectiles(bot: Bot, movementAllowance = 0): Entity[] {
  const travelTime = (entity: Entity) => entity.position.distanceTo(bot.entity.position) / entity.velocity.norm();
  return Object.values(bot.entities)
    .filter((entity) => isIncomingBlazeProjectile(bot, entity, movementAllowance))
    .sort((a, b) => travelTime(a) - travelTime(b));
}
