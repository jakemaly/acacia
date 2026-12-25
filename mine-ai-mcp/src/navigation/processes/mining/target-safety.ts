import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { waterMiningStance } from "../../world/water.js";
import { observeMineflayerBlock, type MineflayerBlock } from "../../mineflayer/world.js";
import type { BlockPosition } from "../../../utils/geometry.js";
import type { MovementPolicy } from "../../movements/policy.js";
import type { WorldView } from "../../world/world.js";
import { plausibleToBreak } from "../../../world/block-classification.js";

const NEIGHBOURS = [
  new Vec3(0, 1, 0),
  new Vec3(0, -1, 0),
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
] as const;

export type MineTargetDecision =
  | {
      readonly kind: "mineable";
      readonly routeMayBreak: boolean;
    }
  | { readonly kind: "prohibited"; readonly reason: string };

export function lavaFacesOf(bot: Bot, position: BlockPosition): BlockPosition[] {
  const centre = new Vec3(position.x, position.y, position.z);
  return NEIGHBOURS.map((offset) => centre.plus(offset)).filter((cell) => bot.blockAt(cell, false)?.name === "lava");
}

const DROP_FALL_DEPTH = 24;

function dropFloorOf(bot: Bot, position: BlockPosition): BlockPosition | null {
  for (let depth = 2; depth <= DROP_FALL_DEPTH + 1; depth++) {
    const above = bot.blockAt(new Vec3(position.x, position.y - depth + 1, position.z), false);
    if (!above || above.boundingBox !== "empty" || above.name === "lava" || above.name === "water" ||
      above.name === "bubble_column") return null;
    const block = bot.blockAt(new Vec3(position.x, position.y - depth, position.z), false);
    if (block?.name === "lava") return { x: position.x, y: position.y - 1, z: position.z };
  }
  return null;
}

function spillClosuresOf(bot: Bot, position: BlockPosition): BlockPosition[] {
  const closures: BlockPosition[] = [];
  for (const offset of NEIGHBOURS) {
    if (offset.y !== 0) continue;
    const cell = { x: position.x + offset.x, y: position.y, z: position.z + offset.z };
    const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z), false);
    if (!block || block.boundingBox !== "empty" || block.name === "lava" || block.name === "water" ||
      block.name === "bubble_column") continue;
    const below = { x: cell.x, y: cell.y - 1, z: cell.z };
    if (bot.blockAt(new Vec3(below.x, below.y, below.z), false)?.name === "lava") closures.push(below);
    else {
      const floor = dropFloorOf(bot, cell);
      if (floor !== null) closures.push(floor);
    }
  }
  return closures;
}

export function lavaClosuresOf(bot: Bot, position: BlockPosition): BlockPosition[] {
  const closures = lavaFacesOf(bot, position).map(({ x, y, z }) => ({ x, y, z }));
  const floor = dropFloorOf(bot, position);
  return [...closures, ...(floor === null ? [] : [floor]), ...spillClosuresOf(bot, position)];
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function fallingColumnStop(
  bot: Bot,
  movements: MovementPolicy,
  position: BlockPosition,
  world: WorldView,
): string | null {
  for (let above = new Vec3(position.x, position.y + 1, position.z); ; above = above.offset(0, 1, 0)) {
    const block = bot.blockAt(above, false);
    if (!block) return "the column above the target is not loaded";
    const observation = observeMineflayerBlock(block);
    if (!observation.traits.falling) return null;
    const cell = { x: above.x, y: above.y, z: above.z };
    if (movements.evaluateBreak(observation, cell, world).decision.kind === "prohibited") {
      return `a ${block.name} resting on the target cannot be broken`;
    }
  }
}

export function evaluateMineTarget(
  bot: Bot,
  movements: MovementPolicy,
  block: MineflayerBlock,
  world: WorldView,
  availableBlocks: number,
): MineTargetDecision {
  if (!plausibleToBreak(block)) return { kind: "prohibited", reason: `${block.name} cannot be broken at all` };
  const position = { x: block.position.x, y: block.position.y, z: block.position.z };
  const evaluation = movements.evaluateBreak(observeMineflayerBlock(block), position, world);
  const decision = evaluation.decision;
  const floodRule = decision.kind === "prohibited" && decision.cause === "opens_into_liquid";
  if (decision.kind === "prohibited" && !floodRule) return { kind: "prohibited", reason: decision.reason };
  const below = world.blockAt(position.x, position.y - 1, position.z);
  const needsIsolation = floodRule || (below.kind === "loaded" && below.traits.liquid === "water");

  const lavaFaces = lavaFacesOf(bot, position).length;
  const spills = spillClosuresOf(bot, position).length;
  const closures = lavaClosuresOf(bot, position).length;
  if (closures > availableBlocks) {
    const needed = [
      lavaFaces > 0 ? plural(lavaFaces, "lava face") : null,
      closures > lavaFaces + spills ? "a floor over lava" : null,
      spills > 0 ? "lava a drop could spill into" : null,
    ].filter((part): part is string => part !== null).join(" and ");
    return {
      kind: "prohibited",
      reason: `${needed}, ${plural(availableBlocks, "block")} available for placement`,
    };
  }
  if (needsIsolation && availableBlocks === 0 && !bot.inventory.items().some((item) => item.name === "bucket") &&
    Reflect.get(bot.entity, "isInWater") !== true &&
    !waterMiningStance((x, y, z) => world.blockAt(x, y, z), { ...position, y: position.y + 1 }, true)) {
    return { kind: "prohibited", reason: "liquid isolation needs a permitted building block or an empty bucket" };
  }
  const falling = fallingColumnStop(bot, movements, position, world);
  if (falling !== null) return { kind: "prohibited", reason: falling };
  return { kind: "mineable", routeMayBreak: !needsIsolation && closures === 0 };
}
