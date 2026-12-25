import type { Vec3 } from "vec3";
import { activationGroupAt } from "../../navigation/world/world.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import type { Bot } from "mineflayer";
import { createMovements, type MovementPolicy } from "../../navigation/index.js";
import { matureNetherWartStates } from "./collection-facts.js";

export interface CollectionMovementOptions {
  readonly protectedBlockNames: readonly string[];
  readonly protectedScaffoldNames: readonly string[];
  readonly scaffolding: boolean;
  readonly exactTarget: Vec3 | null;
  readonly matchingStateIds: ReadonlySet<number>;
  readonly protectedCells?: ReadonlySet<number>;
}

export function createCollectionMovements(bot: Bot, options: CollectionMovementOptions): MovementPolicy {
  const exact = options.exactTarget?.floored() ?? null;
  const targetBlock = exact ? bot.blockAt(exact) : null;
  const targetGroup = exact && targetBlock ? activationGroupAt(observeMineflayerBlock(targetBlock), exact) : null;
  const matureWart = matureNetherWartStates(bot);
  const requestedCropStateIds = new Set([...matureWart].filter((id) => options.matchingStateIds.has(id)));
  const requested = (block: { stateId: number }, position: { x: number; y: number; z: number }) =>
    options.matchingStateIds.has(block.stateId) && (!exact ||
      (position.x === exact.x && position.y === exact.y && position.z === exact.z));
  return createMovements(bot, {
    ...options,
    requestedCropStateIds,
    isRequestedCropBreak: (block, position) => matureWart.has(block.stateId) && requested(block, position),
    isRequestedBreak: (block, position) => {
      if (!options.matchingStateIds.has(block.stateId)) return false;
      if (requested(block, position)) return true;
      return targetGroup !== null && activationGroupAt(block, position) === targetGroup;
    },
    maximumDrop: 3,
    requireHarvestTool: true,
    breakPenalty: 2,
  });
}
