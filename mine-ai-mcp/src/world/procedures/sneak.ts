import type { Bot } from "mineflayer";

export function setSneaking(bot: Bot, sneaking: boolean): void {
  bot.setControlState("sneak", sneaking);
  if (bot.version !== "1.21.4") return;
  bot._client.write("entity_action", {
    entityId: bot.entity.id,
    actionId: sneaking ? 0 : 1,
    jumpBoost: 0,
  });
}
