import type { Bot } from "mineflayer";
import { hardcoreCrystalSupplies, hardcoreEndSupplies, hardcoreNetherSupplies } from "../dragon-loadout.js";
import { REFLEX_AVOIDED_FOODS } from "../../world/food.js";

export type PortalDestination = "overworld" | "the_nether" | "the_end";

type Supply = { recommendation: string; carried: number; required: number };

const shortages = (supplies: Supply[]) => supplies.filter(item => item.carried < item.required);
const listed = (missing: Supply[]) => missing.map(item => `${item.recommendation} (${item.carried}/${item.required})`).join("; ");

export function portalSupplyWarning(bot: Bot, destination: PortalDestination, allowLowSupplies = false): string | null {
  if (bot.game.hardcore && destination === "the_end") {
    const beds = shortages(hardcoreEndSupplies(bot));
    const crystals = shortages(hardcoreCrystalSupplies(bot));
    return beds.length && crystals.length
      ? `[PORTAL_LOW_SUPPLIES] Hardcore End entry paused. Complete either kit. Bed kit needs: ${listed(beds)}. Crystal kit needs: ${listed(crystals)}.`
      : null;
  }
  if (bot.game.hardcore && destination === "the_nether") {
    const missing = shortages(hardcoreNetherSupplies(bot));
    return missing.length
      ? `[PORTAL_LOW_SUPPLIES] Hardcore Nether entry paused. This gate cannot be overridden. Refill: ${listed(missing)}.`
      : null;
  }
  if (destination === "overworld" || allowLowSupplies) return null;
  let food = 0;
  let arrows = 0;
  for (const item of bot.inventory.items()) {
    if (bot.registry.foodsByName[item.name] && !REFLEX_AVOIDED_FOODS.has(item.name)) food += item.count;
    if (item.name === "arrow") arrows += item.count;
  }
  return food < 16 || arrows < 32
    ? `[PORTAL_LOW_SUPPLIES] Portal entry paused: ${food}/16 auto-edible food items and ${arrows}/32 regular arrows carried. Set allow_low_supplies: true to continue regardless.`
    : null;
}
