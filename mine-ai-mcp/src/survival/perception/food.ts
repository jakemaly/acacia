import type { Bot } from "mineflayer";
import { isRawFood, selectReflexFood, type ReflexFood } from "../../world/food.js";
import type { FoodPolicy } from "../policy/contract.js";
import { rawFoodPermitted, type RawFoodVerdict } from "../policy/food.js";

export interface PolicyFoodSelection {
  readonly food: ReflexFood | null;
  readonly withheld: ReflexFood | null;
  readonly verdict: RawFoodVerdict;
}

export function selectPolicyFood(bot: Bot, food: Readonly<FoodPolicy>): PolicyFoodSelection {
  const verdict = rawFoodPermitted(food.raw, { health: bot.health, hunger: bot.food });
  const best = selectReflexFood(bot, { allowRaw: true });
  if (best === null || verdict.permitted || !isRawFood(best.name)) return { food: best, withheld: null, verdict };
  const cooked = selectReflexFood(bot, { allowRaw: false });
  return { food: cooked, withheld: cooked === null ? best : null, verdict };
}
