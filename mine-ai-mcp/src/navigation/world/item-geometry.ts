import type { BlockPosition, EntityObservation, Position3 } from "./world.js";

export function withinItemPickupReach(
  position: Position3,
  item: Pick<EntityObservation, "position" | "width" | "height">,
  margin = 0,
): boolean {
  const horizontalReach = 0.3 + 1 + item.width / 2 - margin;
  return (
    Math.abs(position.x - item.position.x) < horizontalReach &&
    Math.abs(position.z - item.position.z) < horizontalReach &&
    item.position.y < position.y + 1.8 + 0.5 &&
    item.position.y + item.height > position.y - 0.5
  );
}

const BODY_HALF_WIDTH = 0.3;

export const PICKUP_HAZARD_CLEARANCE = 0.2;

export interface PickupHazards {
  readonly west: boolean;
  readonly east: boolean;
  readonly north: boolean;
  readonly south: boolean;
}

const NO_HAZARDS: PickupHazards = Object.freeze({ west: false, east: false, north: false, south: false });

export function nearestPickupPoint(
  feet: BlockPosition,
  item: Pick<EntityObservation, "position">,
  hazards: PickupHazards = NO_HAZARDS,
): Position3 {
  const clamp = (value: number, low: number, lowHazard: boolean, highHazard: boolean) =>
    Math.min(
      Math.max(value, low + BODY_HALF_WIDTH + (lowHazard ? PICKUP_HAZARD_CLEARANCE : 0)),
      low + 1 - BODY_HALF_WIDTH - (highHazard ? PICKUP_HAZARD_CLEARANCE : 0),
    );
  return {
    x: clamp(item.position.x, feet.x, hazards.west, hazards.east),
    y: feet.y,
    z: clamp(item.position.z, feet.z, hazards.north, hazards.south),
  };
}

export const PICKUP_OVERLAP_MARGIN = 0.15;

export function stanceReachesItem(
  feet: BlockPosition,
  item: Pick<EntityObservation, "position" | "width" | "height">,
): boolean {
  return withinItemPickupReach(nearestPickupPoint(feet, item), item, PICKUP_OVERLAP_MARGIN);
}
