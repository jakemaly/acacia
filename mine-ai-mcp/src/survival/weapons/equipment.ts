export const BOW_DRAW_TICKS = 20;
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { Position3 } from "../../utils/index.js";

import { MELEE_RANGE } from "../perception/combat/reach.js";
export type CombatLoadout =
  | { readonly kind: "bow"; readonly weapon: Item; readonly shield: Item | null }
  | {
      readonly kind: "melee";
      readonly weapon: Item | null;
      readonly shield: Item | null;
      readonly cooldownTicks: number;
    };

export const OFF_HAND_SLOT = 45;
const EMPTY_HAND_COOLDOWN_TICKS = 5;
const BOW_MINIMUM_RANGE = 6;
export type CombatStyle = "bow" | "shielded_melee" | "melee";
const MELEE_FAMILIES = [
  { name: "sword", cooldownTicks: 13 },
  { name: "axe", cooldownTicks: 25 },
  { name: "pickaxe", cooldownTicks: 17 },
  { name: "shovel", cooldownTicks: 20 },
  { name: "hoe", cooldownTicks: 20 },
] as const;
const TOOL_MATERIALS = ["netherite", "diamond", "iron", "stone", "golden", "wooden"] as const;

export function readCombatItems(bot: Pick<Bot, "heldItem" | "inventory">): readonly Item[] {
  return [bot.heldItem, bot.inventory.slots[OFF_HAND_SLOT], ...bot.inventory.items()].filter(
    (item): item is Item => !!item,
  );
}

function selectMeleeWeapon(carried: readonly Item[]): { readonly item: Item; readonly cooldownTicks: number } | null {
  for (const family of MELEE_FAMILIES) {
    for (const material of TOOL_MATERIALS) {
      const item = carried.find((item) => item.name === `${material}_${family.name}`);
      if (item) return { item, cooldownTicks: family.cooldownTicks };
    }
  }
  return null;
}

function usableBow(carried: readonly Item[]): Item | null {
  const arrows = carried.some(
    (item) => item.name === "arrow" || item.name === "spectral_arrow" || item.name === "tipped_arrow",
  );
  return arrows ? (carried.find((item) => item.name === "bow") ?? null) : null;
}

export function selectCombatLoadout(carried: readonly Item[], targetOffset: Position3): CombatLoadout {
  const shield = carried.find((item) => item.name === "shield") ?? null;
  const bow = usableBow(carried);
  const distance = Math.hypot(targetOffset.x, targetOffset.y, targetOffset.z);
  if (bow && (distance > BOW_MINIMUM_RANGE || targetOffset.y > MELEE_RANGE))
    return { kind: "bow", weapon: bow, shield };
  return selectMeleeLoadout(carried);
}

export function selectRangedLoadout(carried: readonly Item[]): Extract<CombatLoadout, { kind: "bow" }> | null {
  const weapon = usableBow(carried);
  return weapon ? { kind: "bow", weapon, shield: carried.find((item) => item.name === "shield") ?? null } : null;
}

export function selectMeleeLoadout(carried: readonly Item[]): Extract<CombatLoadout, { kind: "melee" }> {
  const melee = selectMeleeWeapon(carried);
  return {
    kind: "melee",
    weapon: melee?.item ?? null,
    shield: carried.find((item) => item.name === "shield") ?? null,
    cooldownTicks: melee?.cooldownTicks ?? EMPTY_HAND_COOLDOWN_TICKS,
  };
}

export function carriesCombatWeapon(bot: Bot): boolean {
  const carried = readCombatItems(bot);
  return selectMeleeWeapon(carried) !== null || usableBow(carried) !== null;
}

export function carriesRangedWeapon(bot: Bot): boolean {
  return usableBow(readCombatItems(bot)) !== null;
}

export function holdsShield(bot: Bot): boolean {
  return bot.inventory.slots[OFF_HAND_SLOT]?.name === "shield";
}

export async function ensureOffHandShield(bot: Bot, shield: Item): Promise<boolean> {
  if (holdsShield(bot)) return false;
  await bot.equip(shield, "off-hand");
  return true;
}

export async function equipCombatLoadout(bot: Bot, loadout: CombatLoadout,
  options?: { readonly tolerateShieldFailure: true; readonly signal: AbortSignal }): Promise<boolean> {
  let shieldChanged = false;
  if (loadout.shield) {
    try { shieldChanged = await ensureOffHandShield(bot, loadout.shield); }
    catch (cause) {
      options?.signal.throwIfAborted();
      if (!options?.tolerateShieldFailure) throw cause;
    }
  }
  if (loadout.weapon) {
    if (bot.heldItem?.name !== loadout.weapon.name) await bot.equip(loadout.weapon, "hand");
  } else if (bot.heldItem) {
    await bot.unequip("hand");
  }
  return shieldChanged;
}
