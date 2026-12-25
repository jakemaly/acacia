import type { Bot } from "mineflayer";

export function airSupplyTicks(bot: Bot): number | null {
  const index = bot.registry.entitiesByName.player?.metadataKeys?.indexOf("air_supply") ?? -1;
  const value: unknown = index < 0 ? undefined : bot.entity?.metadata?.[index];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}
