import type { Bot } from "mineflayer";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import {
  nearestPickupPoint,
  PICKUP_OVERLAP_MARGIN,
  type PickupHazards,
  withinItemPickupReach,
} from "../world/item-geometry.js";
import { horizontalControlsToward } from "../execution/local-steering.js";
import { damagesOnContact } from "../../world/block-classification.js";

const PICKUP_APPROACH_TICKS = 20;

export async function stepIntoPickupReach(
  bot: Bot,
  entityId: number,
  signal?: AbortSignal,
  maximumTicks = PICKUP_APPROACH_TICKS,
): Promise<boolean> {
  const controls = ["forward", "back", "left", "right"] as const;
  const physics = signal ?? new AbortController().signal;
  const feet = bot.entity.position.floored();
  const damaging = (dx: number, dz: number) =>
    [0, 1].some((dy) => {
      const block = bot.blockAt(feet.offset(dx, dy, dz));
      return block !== null && damagesOnContact(block.name);
    });
  const hazards = (): PickupHazards => ({
    west: damaging(-1, 0),
    east: damaging(1, 0),
    north: damaging(0, -1),
    south: damaging(0, 1),
  });
  const observed = () => {
    const entity = bot.entities[entityId];
    return entity?.position ? { position: entity.position, width: entity.width ?? 0.25, height: entity.height ?? 0.25 } : null;
  };
  try {
    for (let tick = 0; tick < maximumTicks; tick += 1) {
      const item = observed();
      if (!item) return true;
      if (!bot.entity.onGround) break;
      const steer = horizontalControlsToward(bot.entity, nearestPickupPoint(feet, item, hazards()), 0.05);
      for (const control of controls) bot.setControlState(control, steer[control]);
      bot.setControlState("sprint", false);
      await waitForPhysicsTicks(bot, 1, physics);
    }
    const item = observed();
    return item === null || withinItemPickupReach(bot.entity.position, item, PICKUP_OVERLAP_MARGIN);
  } finally {
    for (const control of controls) bot.setControlState(control, false);
  }
}
