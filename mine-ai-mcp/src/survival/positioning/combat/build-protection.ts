import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { findPlacementSupport, placeBlock } from "../../../world/procedures/placement.js";
import type { CombatPolicy } from "../../policy/combat/contract.js";
import { clearInstantObstructionAt, extinguishFireAt } from "../fire-clearance.js";
import { capBlock } from "./hide-blocks.js";
import { isReplaceableForPlacement } from "../../../world/block-classification.js";
import { dryGroundedDigTime, selectHarvestTool } from "../../../navigation/mineflayer/movement-policy.js";

export type ProtectionBuild =
  | { readonly kind: "built"; readonly placed: readonly Vec3[] }
  | { readonly kind: "blocked"; readonly placed: readonly Vec3[]; readonly reason: string };

export function fullProtectionBlock(block: ReturnType<Bot["blockAt"]>): boolean {
  return (
    block?.shapes?.some(([x, y, z, xx, yy, zz]) => x === 0 && y === 0 && z === 0 && xx === 1 && yy >= 1 && zz === 1) ??
    false
  );
}

export async function buildProtection(
  bot: Bot,
  cells: readonly Vec3[],
  options: {
    readonly signal: AbortSignal;
    readonly mayContinue: () => string | null;
    readonly terrain: Readonly<CombatPolicy["terrain"]>;
    readonly blockNames?: readonly string[];
    readonly clearPartialWalls?: boolean;
  },
): Promise<ProtectionBuild> {
  const { signal, mayContinue, terrain } = options;
  const protects = (block: ReturnType<Bot["blockAt"]>) =>
    fullProtectionBlock(block) && (!options.blockNames || options.blockNames.includes(block!.name));
  const pending = [...new Map(cells.map((cell) => [cell.toString(), cell])).values()];
  const placed: Vec3[] = [];
  const blocked = (reason: string): ProtectionBuild => ({ kind: "blocked", placed, reason });
  while (pending.length) {
    signal.throwIfAborted();
    const changed = mayContinue();
    if (changed) return blocked(changed);
    const complete = pending.findIndex((cell) => protects(bot.blockAt(cell)));
    if (complete >= 0) {
      pending.splice(complete, 1);
      continue;
    }
    if (!terrain.place) return blocked("Combat placement prohibited by policy.");
    const item = capBlock(bot, options.blockNames);
    if (!item) return blocked("no block worth placing is carried");
    const index = pending.findIndex((cell) => findPlacementSupport(bot, cell) !== null);
    if (index < 0)
      return blocked(`No reachable supporting face for remaining protection cells: ${pending.join(", ")}.`);
    const cell = pending[index]!;
    if ((await extinguishFireAt(bot, cell, signal, terrain.dig)) === "blocked")
      return blocked(`Fire could not be cleared from protection cell ${cell}.`);
    if ((await clearInstantObstructionAt(bot, cell, signal, terrain.dig)) === "blocked")
      return blocked(`Protection cell ${cell} holds ${bot.blockAt(cell)?.name ?? "a plant"}, which could not be punched out.`);
    const changedAfterClearing = mayContinue();
    if (changedAfterClearing) return blocked(changedAfterClearing);
    let current = bot.blockAt(cell);
    if (options.clearPartialWalls && terrain.dig && current && /_(stairs|fence)$/.test(current.name) && !protects(current)) {
      const adjacent = [cell.offset(0, 1, 0), cell.offset(1, 0, 0), cell.offset(-1, 0, 0),
        cell.offset(0, 0, 1), cell.offset(0, 0, -1)].map((position) => bot.blockAt(position));
      const tool = selectHarvestTool(bot, current);
      if (tool && bot.canDigBlock(current) && !current.getProperties().waterlogged &&
        adjacent.every((block) => block && block.name !== "water" && block.name !== "lava" && !block.getProperties().waterlogged) &&
        dryGroundedDigTime(bot, current, tool) <= 1500) {
        if (bot.heldItem?.type !== tool.type) await bot.equip(tool, "hand");
        signal.throwIfAborted();
        const changedBeforeDig = mayContinue();
        if (changedBeforeDig) return blocked(changedBeforeDig);
        const cancel = () => bot.stopDigging();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await bot.dig(current, true);
        } catch (cause) {
          signal.throwIfAborted();
          return blocked(`Could not clear ${current.name} at ${cell}: ${cause instanceof Error ? cause.message : String(cause)}`);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        signal.throwIfAborted();
        const changedAfterDig = mayContinue();
        if (changedAfterDig) return blocked(changedAfterDig);
        current = bot.blockAt(cell);
      }
    }
    if (!isReplaceableForPlacement(current))
      return blocked(
        `Protection cell ${cell} contains ${current?.name ?? "unobserved terrain"}, which cannot be replaced by placement.`,
      );
    const support = findPlacementSupport(bot, cell);
    if (!support) return blocked(`The supporting face for protection at ${cell} is no longer available.`);
    const context = `${item.name} against ${support.support.name} face ${support.face.x},${support.face.y},${support.face.z}`;
    let result;
    try {
      result = await placeBlock(bot, {
        item,
        ...support,
        expectedCells: [cell],
        matches: protects,
        signal,
      });
    } catch (cause) {
      signal.throwIfAborted();
      return blocked(`${context}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (result.kind === "failed") return blocked(`${context}: ${result.error}`);
    placed.push(cell);
    pending.splice(index, 1);
  }
  return { kind: "built", placed };
}
