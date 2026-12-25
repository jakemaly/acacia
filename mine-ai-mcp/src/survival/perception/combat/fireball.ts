import type { Bot } from "mineflayer";
type Entity = Bot["entity"];
const BLAST_RADIUS = 2;

export function incomingFireball(bot: Bot, range: number): Entity | undefined {
  let first: Entity | undefined;
  let soonest = Infinity;
  for (const entity of Object.values(bot.entities)) {
    if (entity.name !== "fireball" || !entity.isValid) continue;
    const toward = bot.entity.position.offset(0, bot.entity.height / 2, 0).minus(entity.position);
    if (toward.norm() > range) continue;
    let speed = entity.velocity.norm();
    const closing = toward.dot(entity.velocity);
    if (!(speed > 0 && closing > 0)) continue;
    const along = closing / speed;
    const missSquared = toward.dot(toward) - along * along;
    if (missSquared > BLAST_RADIUS ** 2) continue;
    let remaining = along - Math.sqrt(BLAST_RADIUS ** 2 - missSquared);
    let ticks = 0;
    while (remaining > 0 && ticks < soonest) {
      speed = (speed + 0.1) * 0.95;
      ticks += Math.min(1, remaining / speed);
      remaining -= speed;
    }
    if (ticks < soonest) {
      first = entity;
      soonest = ticks;
    }
  }
  return first;
}
