import type { Position3 } from "../utils/index.js";

export const CHUNK_WIDTH = 16;

export interface ChunkPosition {
  readonly chunkX: number;
  readonly chunkZ: number;
}

export function chunkCoordinate(blockCoordinate: number): number {
  return Math.floor(blockCoordinate / CHUNK_WIDTH);
}

export function chunkPosition(position: Pick<Position3, "x" | "z">): ChunkPosition {
  return {
    chunkX: chunkCoordinate(position.x),
    chunkZ: chunkCoordinate(position.z),
  };
}
