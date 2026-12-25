import { Vec3 } from "vec3";

export interface Position3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BlockPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CollisionBox {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export function asVec3(position: Position3): Vec3 {
  return new Vec3(position.x, position.y, position.z);
}

export function cellKey(position: Position3): string {
  return `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
}

const PLAYER_WIDTH = 0.6;
const PLAYER_HEIGHT = 1.8;

export function cellIntersectsPlayerBody(cell: Position3, playerPosition: Position3): boolean {
  return cellIntersectsBody(cell, { position: playerPosition, width: PLAYER_WIDTH, height: PLAYER_HEIGHT });
}

export function cellIntersectsBody(
  cell: Position3,
  body: { readonly position: Position3; readonly width: number; readonly height: number },
): boolean {
  const playerPosition = body.position;
  const halfWidth = body.width / 2;
  return (
    cell.x < playerPosition.x + halfWidth &&
    cell.x + 1 > playerPosition.x - halfWidth &&
    cell.y < playerPosition.y + body.height &&
    cell.y + 1 > playerPosition.y &&
    cell.z < playerPosition.z + halfWidth &&
    cell.z + 1 > playerPosition.z - halfWidth
  );
}
