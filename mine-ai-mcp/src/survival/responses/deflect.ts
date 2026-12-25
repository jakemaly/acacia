import type { Bot } from "mineflayer";
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";

type Entity = Parameters<Bot["attack"]>[0];

function inWindow(target: Entity, eye: Entity["position"], ticks: number) {
  let position = target.position.clone();
  let velocity = target.velocity.clone();
  const halfWidth = target.width / 2;
  for (let tick = 0; tick <= ticks; tick += 1) {
    const dx = Math.max(0, Math.abs(eye.x - position.x) - halfWidth);
    const dy = Math.max(position.y - eye.y, eye.y - position.y - target.height, 0);
    const dz = Math.max(0, Math.abs(eye.z - position.z) - halfWidth);
    if (Math.hypot(dx, dy, dz) <= ATTACK_REACH) return true;
    velocity = velocity.plus(velocity.unit().scaled(0.1)).scaled(0.95);
    position = position.plus(velocity);
  }
  return false;
}
const ATTACK_REACH = 3;

export async function deflectFireball(bot: Bot, targetId: number, signal: AbortSignal) {
  const target = bot.entities[targetId];
  if (!target?.isValid)
    return { kind: "unobserved" as const, attacks: 0, observation: "Fireball disappeared before defense began." };
  const incoming = target.velocity.clone();
  let lastPosition = target.position.clone();
  let staleTicks = 0;
  let attacks = 0;
  bot.clearControlStates();
  bot.deactivateItem();
  while (target.isValid && bot.health > 0) {
    signal.throwIfAborted();
    if (target.velocity.dot(incoming) < 0) {
      return {
        kind: "reflected" as const,
        attacks,
        observation: "Observed the fireball reverse its incoming direction.",
      };
    }
    const eye = bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
    const toward = eye.minus(target.position);
    if (target.velocity.dot(toward) <= 0) break;
    staleTicks = lastPosition.equals(target.position) ? staleTicks + 1 : 0;
    if (staleTicks > 20) break;
    lastPosition = target.position.clone();
    await bot.lookAt(eye.minus(incoming), true);
    signal.throwIfAborted();
    if (!target.isValid || target.velocity.dot(incoming) < 0) continue;
    if (inWindow(target, eye, staleTicks + 2)) {
      bot.attack(target);
      attacks += 1;
    }
    await bot.waitForTicks(1);
  }
  return {
    kind: "unobserved" as const,
    attacks,
    observation: "Fireball disappeared or passed without an observed reversal.",
  };
}
