import type { Bot } from "mineflayer";

export interface Enchantment {
  readonly name: string | null;
  readonly lvl: number;
}

type InventoryItem = ReturnType<Bot["inventory"]["items"]>[number];

export function enchantmentsOf(bot: Pick<Bot, "registry">, item: InventoryItem | null | undefined): Enchantment[] {
  if (!item) return [];
  const raw: unknown = item.enchants;
  if (Array.isArray(raw)) return raw as Enchantment[];
  const component = raw as { readonly enchantments?: unknown } | null;
  const entries = component?.enchantments;
  if (!Array.isArray(entries)) return [];
  return entries.map((entry: { readonly id?: number; readonly level?: number }) => ({
    name: typeof entry.id === "number" ? (bot.registry.enchantments[entry.id]?.name ?? null) : null,
    lvl: typeof entry.level === "number" ? entry.level : 0,
  }));
}
