import { PLAYER_HALF_WIDTH } from "../../world/player-physics.js";
import { isDry, isHeadPassable, isPassable, isSafeSupport, navigationFeet } from "../world/block-geometry.js";
import type { Position3, WorldView } from "../world/world.js";

const STRIDE_HALF_WIDTH = PLAYER_HALF_WIDTH + 0.14;

export function supportedStride(world: Pick<WorldView, "blockAt">, from: Position3, to: Position3): boolean {
  const y = navigationFeet(from, true).y;
  if (navigationFeet(to, true).y !== y) return false;
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  const steps = Math.max(1, Math.ceil(length / 0.2));
  for (let step = 0; step <= steps; step++) {
    const fraction = step / steps;
    const centreX = from.x + (to.x - from.x) * fraction;
    const centreZ = from.z + (to.z - from.z) * fraction;
    for (let x = Math.floor(centreX - STRIDE_HALF_WIDTH); x < centreX + STRIDE_HALF_WIDTH; x++) {
      for (let z = Math.floor(centreZ - STRIDE_HALF_WIDTH); z < centreZ + STRIDE_HALF_WIDTH; z++) {
        const floor = world.blockAt(x, y - 1, z);
        const feet = world.blockAt(x, y, z);
        const head = world.blockAt(x, y + 1, z);
        if (floor.kind !== "loaded" || !floor.geometry.fullCube || !isSafeSupport(floor) ||
          !isDry(feet) || !isPassable(feet) || !isDry(head) || !isHeadPassable(head)) return false;
      }
    }
  }
  return true;
}

export function strideCandidates(from: Position3, distance: number) {
  return Array.from({ length: 8 }, (_, index): Position3 => {
    const angle = index * Math.PI / 4;
    return { x: from.x + Math.cos(angle) * distance, y: from.y, z: from.z + Math.sin(angle) * distance };
  });
}

export function hasStrideClearance(world: Pick<WorldView, "blockAt">, from: Position3, to: Position3): boolean {
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  if (length === 0) return supportedStride(world, from, to);
  const scale = 1 + 0.35 / length;
  return supportedStride(world, from, {
    x: from.x + (to.x - from.x) * scale,
    y: to.y,
    z: from.z + (to.z - from.z) * scale,
  });
}
