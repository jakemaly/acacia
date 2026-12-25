import type { Bot } from "mineflayer";
import { waitForSignal } from "../../utils/signals.js";

export const INVENTORY_SETTLE_MS = 250;

export interface SettledInventoryCount {
  readonly count: number;
  readonly confirmed: boolean;
}

export function carriedCount(
  bot: Bot,
  itemName: string,
  matches?: (item: ReturnType<Bot["inventory"]["items"]>[number]) => boolean,
): number {
  return bot.inventory.items().reduce((total, item) => total + (item.name === itemName && (!matches || matches(item)) ? item.count : 0), 0);
}

export function settledNow(bot: Bot, itemName: string): SettledInventoryCount {
  return { count: carriedCount(bot, itemName), confirmed: true };
}

export async function settleInventoryCount(
  bot: Bot,
  itemName: string,
  expected: number,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<SettledInventoryCount> {
  return settleCount(bot, itemName, (count) => count === expected, options);
}

export function settleInventoryMinimum(
  bot: Bot,
  itemName: string,
  minimum: number,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<SettledInventoryCount> {
  return settleCount(bot, itemName, (count) => count >= minimum, options);
}

async function settleCount(
  bot: Bot,
  itemName: string,
  accepts: (count: number) => boolean,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<SettledInventoryCount> {
  const reached = await waitForSignal(() => accepts(carriedCount(bot, itemName)), bot.inventory, "updateSlot", {
    timeoutMs: options.timeoutMs ?? INVENTORY_SETTLE_MS,
    context: { signal: options.signal },
  });
  return { count: carriedCount(bot, itemName), confirmed: reached === true };
}
