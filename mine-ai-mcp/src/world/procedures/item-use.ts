import type { Bot } from "mineflayer";
import { asVec3, type Position3 } from "../../utils/index.js";
import type { InventoryItem } from "./placement.js";
import { carriedCount } from "../watchers/inventory-count.js";
import type { WorldBlock } from "../block-classification.js";

export interface ExpectedCell {
  readonly position: Position3;
  readonly matches: (block: WorldBlock) => boolean;
}

export interface ItemUse {
  readonly item: InventoryItem;
  readonly lookAt: Position3;
  readonly on?: { readonly block: WorldBlock; readonly face: Position3 };
  readonly expectedCells?: readonly ExpectedCell[];
  readonly expectedHeldItem?: string | null;
  readonly expectedInventoryGain?: { readonly item: string; readonly count: number; readonly matches?: (item: InventoryItem) => boolean };
  readonly timeoutTicks?: number;
  readonly signal?: AbortSignal;
}

export type ItemUseResult = { kind: "used" } | { kind: "failed"; error: string };

const DEFAULT_TIMEOUT_TICKS = 40;

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function cellsSettled(bot: Bot, use: ItemUse): boolean {
  return (use.expectedCells ?? []).every((cell) => {
    const block = bot.blockAt(asVec3(cell.position));
    return block !== null && cell.matches(block);
  });
}

function handSettled(bot: Bot, use: ItemUse): boolean {
  if (use.expectedHeldItem === undefined) return true;
  return (bot.heldItem?.name ?? null) === use.expectedHeldItem;
}

function observed(bot: Bot, use: ItemUse): string {
  const cells = (use.expectedCells ?? []).map((cell) => {
    const block = bot.blockAt(asVec3(cell.position));
    return `(${cell.position.x}, ${cell.position.y}, ${cell.position.z})=${block?.name ?? "unloaded"}`;
  });
  const hand = use.expectedHeldItem === undefined ? [] : [`hand=${bot.heldItem?.name ?? "empty"}`];
  return [...cells, ...hand].join(", ");
}

export async function useItemAt(bot: Bot, use: ItemUse): Promise<ItemUseResult> {
  const timeoutTicks = use.timeoutTicks ?? DEFAULT_TIMEOUT_TICKS;
  const gain = use.expectedInventoryGain;
  const inventoryBefore = gain ? carriedCount(bot, gain.item, gain.matches) : 0;
  try {
    use.signal?.throwIfAborted();
    await bot.equip(use.item, "hand");
    use.signal?.throwIfAborted();
    await bot.lookAt(asVec3(use.lookAt), true);
    use.signal?.throwIfAborted();
    if (use.on) await bot.activateBlock(use.on.block, asVec3(use.on.face));
    else bot.activateItem();
    for (let tick = 0; tick < timeoutTicks; tick += 1) {
      await bot.waitForTicks(1);
      use.signal?.throwIfAborted();
      const inventorySettled = !gain || carriedCount(bot, gain.item, gain.matches) >= inventoryBefore + gain.count;
      if (cellsSettled(bot, use) && handSettled(bot, use) && inventorySettled) return { kind: "used" };
    }
    return {
      kind: "failed",
      error: `The use of ${use.item.name} was not confirmed within ${timeoutTicks} ticks; observed ${[
        observed(bot, use),
        ...(gain
          ? [
              `${gain.item} inventory=${carriedCount(bot, gain.item, gain.matches)}, expected at least ${inventoryBefore + gain.count}`,
            ]
          : []),
      ]
        .filter(Boolean)
        .join(", ")}.`,
    };
  } catch (cause) {
    if (use.signal?.aborted) throw cause;
    return { kind: "failed", error: message(cause) };
  } finally {
    if (bot.usingHeldItem) bot.deactivateItem();
  }
}
