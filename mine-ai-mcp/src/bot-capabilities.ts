import type { Bot } from "mineflayer";
import { acknowledgeEndCredits } from "./world/procedures/end-credits.js";
import { observeDamageRegistry } from "./world/watchers/damage-registry.js";

export const BOT_PHYSICS_OPTIONS = { maxCatchupTicks: 1 } as const;

export function loadBotPlugins(bot: Bot): void {
  observeDamageRegistry(bot);
  acknowledgeEndCredits(bot);
}
