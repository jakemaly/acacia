import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { hasStrideClearance, strideCandidates } from "../../../navigation/execution/supported-stride.js";
import type { Position3, WorldView } from "../../../navigation/world/world.js";
import { projectileContact } from "../../perception/combat/exposure.js";
import { arrowImpact } from "../../perception/combat/shield-projectiles.js";

export const GUARDED_STRIDE_TICKS = 15;
const STRIDE_DISTANCE = 0.65;
const WALK_SPEED = 0.2;
const COVERS = Math.cos(75 * Math.PI / 180);

function toward(from: Vec3, to: Position3): Vec3 {
  return new Vec3(to.x - from.x, 0, to.z - from.z);
}

function exposedShots(bot: Bot, target: Position3, facing: Vec3): Set<number> {
  const from = bot.entity.position;
  const heading = toward(from, facing).normalize();
  const delta = toward(from, target);
  const distance = delta.norm();
  const speed = bot.physics.itemUseSlowdown ? WALK_SPEED / 5 : WALK_SPEED;
  const motion = {
    untilTick: GUARDED_STRIDE_TICKS,
    at: (tick: number) => distance === 0 ? from :
      from.plus(delta.scaled(Math.min(1, Math.max(0, tick - 2) * speed / distance))),
  };
  const shots = new Set<number>();
  for (const projectile of Object.values(bot.entities)) {
    if (projectile.name === "small_fireball" && projectile.isValid) {
      const body = { position: from, width: bot.entity.width + 0.08, height: bot.entity.height };
      const samples = distance === 0 ? 1 : 5;
      for (let step = 0; step < samples; step++) {
        body.position = from.plus(delta.scaled(step / 4));
        const contact = projectileContact(bot.world, projectile, body);
        if (!contact || heading.dot(toward(body.position, contact).normalize()) >= COVERS) continue;
        shots.add(projectile.id);
        break;
      }
      continue;
    }
    const impact = arrowImpact(bot, projectile, 0.04 + Math.min(distance, speed) / 2, bot.entity, motion);
    if (!impact) continue;
    const angle = toward(motion.at(impact.ticks), impact.position).normalize();
    if (heading.dot(angle) < COVERS) shots.add(projectile.id);
  }
  return shots;
}

export function safeGuardedStride(bot: Bot, world: Pick<WorldView, "blockAt">, target: Position3, facing: Vec3): boolean {
  if (!hasStrideClearance(world, bot.entity.position, target)) return false;
  const stationary = exposedShots(bot, bot.entity.position, facing);
  return [...exposedShots(bot, target, facing)].every((id) => stationary.has(id));
}

export function guardedStrideTarget(bot: Bot, world: Pick<WorldView, "blockAt">, quarry: Position3, facing: Vec3) {
  const from = bot.entity.position;
  const stationary = exposedShots(bot, from, facing);
  const exposedAtRest = stationary.size;
  const distanceTo = (point: Position3) => Math.hypot(point.x - quarry.x, point.z - quarry.z);
  const distance = distanceTo(from);
  let best: { target: Position3; exposedAtRest: number; exposedMoving: number; advance: number } | null = null;
  for (const target of strideCandidates(from, STRIDE_DISTANCE)) {
    if (!hasStrideClearance(world, from, target)) continue;
    const moving = exposedShots(bot, target, facing);
    if ([...moving].some((id) => !stationary.has(id))) continue;
    const exposedMoving = moving.size;
    const advance = distance - distanceTo(target);
    if (exposedMoving === exposedAtRest && advance < 0.18) continue;
    if (!best || exposedMoving < best.exposedMoving || (exposedMoving === best.exposedMoving && advance > best.advance))
      best = { target, exposedAtRest, exposedMoving, advance };
  }
  return best;
}
