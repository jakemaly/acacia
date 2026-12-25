import type { Bot } from "mineflayer";
import { asVec3, type Position3 } from "../../utils/geometry.js";

const returns = new WeakMap<Bot, Position3>();

export function observeFortressReturn(bot: Bot, portal: Position3, lifetime: AbortSignal): void {
  if (lifetime.aborted) return;
  const observed = { ...portal };
  returns.set(bot, observed);
  lifetime.addEventListener("abort", () => {
    if (returns.get(bot) === observed) returns.delete(bot);
  }, { once: true });
}

export function fortressReturnTarget(bot: Bot): Position3 | null {
  const target = returns.get(bot);
  if (!target || bot.game.dimension?.replace(/^minecraft:/, "") !== "the_nether") return null;
  const observed = bot.blockAt(asVec3(target));
  return observed && observed.name !== "nether_portal" ? null : target;
}
