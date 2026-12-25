import type { Bot } from "mineflayer";
import { enchantmentsOf } from "./enchantments.js";

export function installNormalizedDigTime(bot: Bot): () => void {
  const original = bot.digTime;
  const digTime: Bot["digTime"] = (block) => {
    const held = bot.heldItem;
    const helmet = bot.inventory.slots[bot.getEquipmentDestSlot("head")];
    const eyeLevel = Reflect.get(bot, "_getBlockAtEyeLevel") as () => { name: string } | null | undefined;
    const eye = eyeLevel();
    return block.digTime(
      held?.type ?? null,
      bot.game.gameMode === "creative",
      eye?.name === "water" || eye?.name === "flowing_water",
      !bot.entity.onGround,
      [...enchantmentsOf(bot, held), ...enchantmentsOf(bot, helmet)],
      bot.entity.effects,
    );
  };
  bot.digTime = digTime;
  return () => { if (bot.digTime === digTime) bot.digTime = original; };
}
