import type { BlockObservation, BlockPosition, WorldView } from "./world.js";
import { isHeadPassable, isSafeSupport } from "./block-geometry.js";
import { openWaterSurface } from "./swimming.js";

export function waterMiningStance(read: WorldView["blockAt"], feet: BlockPosition, supported: boolean): boolean {
  const body = read(feet.x, feet.y, feet.z);
  if (body.kind !== "loaded" || body.traits.liquid !== "water" || !body.traits.liquidSource ||
    body.traits.waterlogged || body.collisionShapes.length > 0) return false;
  const head = read(feet.x, feet.y + 1, feet.z);
  if (head.kind !== "loaded") return false;
  if (head.traits.liquid === null && isHeadPassable(head)) return true;
  return supported && openWaterSurface(read, feet) !== null;
}

export type WaterOccupancy = "surface" | "shallow_submerged" | "submerged" | "unavailable";

export function waterOccupancy(
  read: (x: number, y: number, z: number) => BlockObservation,
  x: number,
  y: number,
  z: number,
): WaterOccupancy {
  const feet = read(x, y, z);
  if (feet.kind !== "loaded" || feet.traits.liquid !== "water") return "unavailable";
  const head = read(x, y + 1, z);
  if (head.kind !== "loaded") return "unavailable";
  const below = read(x, y - 1, z);
  const floor = isSafeSupport(below);
  const dryHead = head.traits.liquid === null && isHeadPassable(head);
  if (dryHead) {
    const shallow =
      floor || (below.kind === "loaded" && below.traits.liquid === "water" && isSafeSupport(read(x, y - 2, z)));
    return feet.traits.liquidSource || shallow ? "surface" : "unavailable";
  }
  const above = read(x, y + 2, z);
  return floor &&
    head.traits.liquid === "water" &&
    above.kind === "loaded" &&
    above.traits.liquid === null &&
    isHeadPassable(above)
    ? "shallow_submerged"
    : (feet.traits.liquidSource || floor) && head.traits.liquid === "water" && head.traits.liquidSource &&
        feet.collisionShapes.length === 0 && head.collisionShapes.length === 0 ? "submerged" : "unavailable";
}
