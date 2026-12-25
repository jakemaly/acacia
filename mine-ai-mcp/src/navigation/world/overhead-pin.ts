import type { BlockPosition, Position3, WorldView } from "./world.js";

const STANDING_HEIGHT = 1.8;
const CRAWLING_HEIGHT = 0.6;
const HALF_WIDTH = 0.3;

export function overheadPinningCell(world: WorldView, position: Position3): BlockPosition | null {
  const top = position.y + STANDING_HEIGHT;
  const clearance = position.y + CRAWLING_HEIGHT;
  const feetY = Math.floor(position.y);
  const minX = position.x - HALF_WIDTH;
  const maxX = position.x + HALF_WIDTH;
  const minZ = position.z - HALF_WIDTH;
  const maxZ = position.z + HALF_WIDTH;
  for (let y = feetY; y <= feetY + 2; y += 1)
    for (let x = Math.floor(minX); x <= Math.floor(maxX); x += 1)
      for (let z = Math.floor(minZ); z <= Math.floor(maxZ); z += 1) {
        const block = world.blockAt(x, y, z);
        if (block.kind !== "loaded") continue;
        for (const box of block.collisionShapes) {
          const bottom = y + box.minY;
          if (bottom <= clearance || bottom >= top) continue;
          if (x + box.maxX <= minX || x + box.minX >= maxX || z + box.maxZ <= minZ || z + box.minZ >= maxZ) continue;
          return { x, y, z };
        }
      }
  return null;
}
