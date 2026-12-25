import type { Bot } from "mineflayer";
import { createRequire } from "node:module";

type ChatMessageLoader = (registry: unknown) => { fromNotch(message: unknown): { toString(): string } };

const loadChatMessage = createRequire(import.meta.url)("prismarine-chat") as ChatMessageLoader;

export function deathMessage(bot: Bot, message: unknown): string | null {
  try {
    const text = loadChatMessage(bot.registry).fromNotch(message).toString().trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
