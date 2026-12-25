import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import { SupportedPositionHold } from "../../navigation/index.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { incomingShieldProjectiles } from "../perception/combat/shield-projectiles.js";
import type { CombatPolicy } from "../policy/combat/contract.js";
import { guardHealthRefusal } from "../policy/combat/health.js";
import { ensureOffHandShield, holdsShield } from "./equipment.js";
import { CombatItemUse } from "./item-use.js";
import { projectileShieldFacing } from "./shield-facing.js";

export const RETREAT_PROJECTILE_ALLOWANCE = 2;

type RetreatGuardResult = { kind: "finished" } | { kind: "stopped"; reason: string };

export function retreatGuardLimit(bot: Bot, policy: Readonly<CombatPolicy>): string | null {
  const health = guardHealthRefusal(bot.health, policy);
  if (health) return health;
  if (!holdsShield(bot)) return "Stationary projectile guard lost its equipped shield.";
  return null;
}

export async function guardRetreatProjectiles(
  bot: Bot,
  navigation: NavigationRuntime,
  signal: AbortSignal,
  deadline: number,
  policy: Readonly<CombatPolicy>,
  escapeRequired: () => boolean = () => false,
): Promise<RetreatGuardResult> {
  const footing = new SupportedPositionHold(bot, navigation.world);
  let replacementFailures = 0;
  const tick = () => footing.tick();
  const face = async () => {
    const facing = projectileShieldFacing(bot, RETREAT_PROJECTILE_ALLOWANCE);
    if (facing) await bot.lookAt(facing, true);
  };
  const itemUse = new CombatItemUse(bot, async (ticks) => {
    for (let held = 0; held < ticks; held++) {
      if (signal.aborted || escapeRequired()) return;
      await face();
      await waitForPhysicsTicks(bot, 1, signal);
      if (!holdsShield(bot) && policy.shield && !signal.aborted && !escapeRequired() &&
        Date.now() < deadline && !guardHealthRefusal(bot.health, policy)) {
        const spare = bot.inventory.items().find(item => item.name === "shield");
        if (spare && replacementFailures < 3) {
          itemUse.invalidateShield();
          try { await ensureOffHandShield(bot, spare); }
          catch {
            signal.throwIfAborted();
            replacementFailures++;
            continue;
          }
          signal.throwIfAborted();
          if (!escapeRequired() && policy.shield && Date.now() < deadline &&
            !guardHealthRefusal(bot.health, policy) && holdsShield(bot)) itemUse.activateShield();
        }
      }
    }
  });
  bot.on("physicsTick", tick);
  try {
    await face();
    return await itemUse.guardUntil<RetreatGuardResult>(() => {
      if (signal.aborted || escapeRequired() || bot.health <= 0 || Date.now() >= deadline) return { kind: "finished" };
      const reason = retreatGuardLimit(bot, policy);
      if (reason && !holdsShield(bot) && !guardHealthRefusal(bot.health, policy) && policy.shield &&
        replacementFailures < 3 && bot.inventory.items().some(item => item.name === "shield")) return null;
      if (reason) return { kind: "stopped", reason };
      return incomingShieldProjectiles(bot, RETREAT_PROJECTILE_ALLOWANCE).length > 0 ? null : { kind: "finished" };
    });
  } finally {
    try {
      await itemUse.neutralise(() => footing.stop(signal), signal);
    } finally {
      bot.off("physicsTick", tick);
    }
  }
}
