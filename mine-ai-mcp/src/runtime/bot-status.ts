import type { Bot } from "mineflayer";
import type { EventEmitter } from "node:events";
import { snapshotBotStatus, updateBotStatus, type SqlBotData } from "../bot-data/index.js";

export const BOT_STATUS_COALESCE_MS = 250;
export const BOT_STATUS_HEARTBEAT_MS = 1_000;

export interface BotStatusTiming {
  readonly coalesceMs: number;
  readonly heartbeatMs: number;
}

function reportToStderr(message: string): void {
  process.stderr.write(`[bot-status] ${message}\n`);
}

export function observeBotStatus(
  bot: Bot,
  data: SqlBotData,
  timing: Partial<BotStatusTiming> = {},
  report: (message: string) => void = reportToStderr,
): () => void {
  const coalesceMs = timing.coalesceMs ?? BOT_STATUS_COALESCE_MS;
  const heartbeatMs = timing.heartbeatMs ?? BOT_STATUS_HEARTBEAT_MS;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let window: EventEmitter | null = null;
  let lastError: string | null = null;
  const refresh = () => {
    pending = undefined;
    try {
      updateBotStatus(data, snapshotBotStatus(bot));
      lastError = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) report(message);
      lastError = message;
    }
  };
  const changed = () => {
    pending ??= setTimeout(refresh, coalesceMs);
    pending.unref();
  };
  const watchWindow = () => {
    window?.off("updateSlot", changed);
    window = bot.currentWindow as unknown as EventEmitter | null;
    window?.on("updateSlot", changed);
    changed();
  };
  const events = ["heldItemChanged", "spawn", "respawn", "health", "death"] as const;
  using subscriptions = new DisposableStack();
  bot.inventory.on("updateSlot", changed);
  subscriptions.defer(() => bot.inventory.off("updateSlot", changed));
  for (const event of events) {
    bot.on(event, changed);
    subscriptions.defer(() => bot.off(event, changed));
  }
  for (const event of ["windowOpen", "windowClose"] as const) {
    bot.on(event, watchWindow);
    subscriptions.defer(() => bot.off(event, watchWindow));
  }
  subscriptions.defer(() => {
    window?.off("updateSlot", changed);
    clearTimeout(pending);
  });
  watchWindow();
  const heartbeat = setInterval(changed, heartbeatMs);
  heartbeat.unref();
  subscriptions.defer(() => clearInterval(heartbeat));
  const ended = () => owned.dispose();
  bot.once("end", ended);
  subscriptions.defer(() => bot.off("end", ended));
  const owned = subscriptions.move();
  return () => owned.dispose();
}
