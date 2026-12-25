import type { CombatPolicy } from "./contract.js";

export function recoveryHealth(policy: Readonly<CombatPolicy>): number {
  return Math.max(policy.recover_to_health, policy.engage_min_health);
}

export function needsCombatRecovery(health: number, minimum: number): boolean {
  return health > 0 && health < minimum;
}

export function guardHealthRefusal(health: number, policy: Readonly<CombatPolicy>): string | null {
  return health < policy.critical_health ? `Stationary projectile guard reached ${health} health.` : null;
}
