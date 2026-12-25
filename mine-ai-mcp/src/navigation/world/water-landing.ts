import type { BlockPosition, Position3, WorldView } from "./world.js";
import { isSafeSupport } from "./block-geometry.js";
export interface WaterLanding {
  readonly cell: BlockPosition;
  readonly ticks: number;
  readonly drop: number;
}
export function waterableLanding(world: Pick<WorldView, "blockAt">, cell: BlockPosition): boolean {
  const floor = world.blockAt(cell.x, cell.y - 1, cell.z);
  const feet = world.blockAt(cell.x, cell.y, cell.z);
  const head = world.blockAt(cell.x, cell.y + 1, cell.z);
  return floor.kind === "loaded" && floor.geometry.fullCube && isSafeSupport(floor) &&
    !floor.traits.waterlogged && !floor.traits.waterloggable && !floor.traits.falling &&
    feet.kind === "loaded" && feet.traits.empty && feet.traits.liquid === null && !feet.traits.waterlogged && !feet.traits.damaging &&
    head.kind === "loaded" && head.traits.empty && head.traits.liquid === null && !head.traits.waterlogged && !head.traits.damaging;
}
function clearBodySweep(world: Pick<WorldView, "blockAt">, from: Position3, to: Position3): boolean {
  for (let x = Math.floor(Math.min(from.x, to.x) - 0.299); x <= Math.floor(Math.max(from.x, to.x) + 0.299); x++)
    for (let z = Math.floor(Math.min(from.z, to.z) - 0.299); z <= Math.floor(Math.max(from.z, to.z) + 0.299); z++)
      for (let y = Math.floor(Math.min(from.y, to.y) + 0.001); y <= Math.floor(Math.max(from.y, to.y) + 1.799); y++) {
        const block = world.blockAt(x, y, z);
        if (block.kind === "unloaded" || block.collisionShapes.length || block.traits.liquid || block.traits.damaging) return false;
      }
  return true;
}
function sweepAgainstWalls(world: Pick<WorldView, "blockAt">, from: Position3, to: Position3): { x: number; z: number } | null {
  for (const [x, z] of [[to.x, to.z], [from.x, to.z], [to.x, from.z], [from.x, from.z]] as const)
    if (clearBodySweep(world, from, { x, y: to.y, z })) return { x, z };
  return null;
}
export function predictWaterLanding(position: Position3, velocity: Position3, world: Pick<WorldView, "blockAt">): WaterLanding | null {
  let { x, y, z } = position;
  let vx = velocity.x, vy = velocity.y, vz = velocity.z;
  let peak = y;
  for (let ticks = 1; ticks <= 100; ticks++) {
    const from = { x, y, z };
    const nextY = y + vy;
    x += vx;
    z += vz;
    if (vy < 0)
      for (let floorY = Math.floor(y); floorY >= Math.floor(nextY) - 1; floorY--) {
        if (floorY + 1 > y + 0.001 || floorY + 1 < nextY - 0.001)
          continue;
        const contacts: BlockPosition[] = [];
        for (let fx = Math.floor(Math.min(from.x, x) - 0.299); fx <= Math.floor(Math.max(from.x, x) + 0.299); fx++)
          for (let fz = Math.floor(Math.min(from.z, z) - 0.299); fz <= Math.floor(Math.max(from.z, z) + 0.299); fz++) {
            const floor = world.blockAt(fx, floorY, fz);
            if (floor.kind === "unloaded") return null;
            if (floor.collisionShapes.length || floor.traits.liquid)
              contacts.push({ x: fx, y: floorY + 1, z: fz });
          }
        if (contacts.length) {
          const landed = sweepAgainstWalls(world, from, { x, y: floorY + 1, z });
          if (!landed) return null;
          const cell = contacts.filter(cell =>
            cell.x + 1 > landed.x - 0.299 && cell.x < landed.x + 0.299 &&
            cell.z + 1 > landed.z - 0.299 && cell.z < landed.z + 0.299 && waterableLanding(world, cell),
          ).sort((a, b) =>
            (a.x + 0.5 - landed.x) ** 2 + (a.z + 0.5 - landed.z) ** 2 -
            ((b.x + 0.5 - landed.x) ** 2 + (b.z + 0.5 - landed.z) ** 2),
          )[0];
          return cell ? { cell, ticks, drop: peak - cell.y } : null;
        }
      }
    const moved = sweepAgainstWalls(world, from, { x, y: nextY, z });
    if (!moved) return null;
    if (moved.x !== x) vx = 0;
    if (moved.z !== z) vz = 0;
    x = moved.x;
    z = moved.z;
    y = nextY;
    peak = Math.max(peak, y);
    vx *= 0.91;
    vz *= 0.91;
    vy = (vy - 0.08) * 0.98;
  }
  return null;
}
