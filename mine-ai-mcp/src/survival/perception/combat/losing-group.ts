import type { Bot } from "mineflayer";
import { outmatchesInGroups } from "../../policy/combat/decision.js";
import type { ResponseContext } from "./context.js";
import { isThreat } from "./threats.js";

export function losingGroupNearby(bot: Bot, context: ResponseContext, atLeast = 1): boolean {
  return Object.values(bot.entities).filter((entity) =>
    entity?.isValid && outmatchesInGroups(entity.name ?? "") && isThreat(bot, entity, context) &&
    entity.position.distanceTo(bot.entity.position) < context.policy.evade_safe_range).length >= atLeast;
}
