import type { Bot } from "mineflayer";
import { isInFire, isInLava } from "../perception/body.js";
import type { CombatPerception } from "../perception/combat/observations.js";
import type { CombatPolicy } from "../policy/combat/contract.js";
import { fortressReturnTarget } from "../state/fortress-return.js";
import { holdsShield } from "../weapons/equipment.js";
import { observeProjectileDefence } from "../weapons/shield-facing.js";

export function fortressReturnCanResume(bot: Bot, perception: Pick<CombatPerception, "read">, policy: CombatPolicy): boolean {
  if (!fortressReturnTarget(bot) || !policy.shield || !holdsShield(bot) || bot.health < policy.engage_min_health ||
    isInFire(bot) || isInLava(bot) || perception.read().some(({ meleeImminent }) => meleeImminent)) return false;
  const defence = observeProjectileDefence(bot, 0.65);
  return !defence?.projectiles.length && !defence?.imminent &&
    !defence?.windupForecasts.some(({ impactInTicks }) => impactInTicks <= 2);
}
