import { COAST_TICKS } from "../../world/player-physics.js";
import {
  blockPosition,
  type BlockObservation,
  type BlockPosition,
  type BlockTraits,
  type CollisionBox,
  type Position3,
  type WorldView,
} from "./world.js";

export function canReleaseOnObservedGround(
  world: WorldView,
  body: { readonly position: Position3; readonly velocity: Position3; readonly onGround: boolean },
): boolean {
  if (!body.onGround) return false;
  const dx = body.velocity.x * COAST_TICKS;
  const dz = body.velocity.z * COAST_TICKS;
  const samples = Math.max(1, Math.ceil(Math.hypot(dx, dz) * 2));
  for (let index = 0; index <= samples; index++) {
    const at = navigationFeet(
      { x: body.position.x + (dx * index) / samples, y: body.position.y, z: body.position.z + (dz * index) / samples },
      true,
    );
    if (
      !isSafeSupport(world.blockAt(at.x, at.y - 1, at.z)) ||
      !isPassable(world.blockAt(at.x, at.y, at.z)) ||
      !isHeadPassable(world.blockAt(at.x, at.y + 1, at.z))
    )
      return false;
  }
  return true;
}

export function hasSupportedCorridor(world: WorldView, from: Position3, displacement: Position3): boolean {
  const samples = Math.max(1, Math.ceil(Math.hypot(displacement.x, displacement.z) * 4));
  const y = navigationFeet(from, true).y;
  for (let sample = 0; sample <= samples; sample++) {
    const px = from.x + (displacement.x * sample) / samples;
    const pz = from.z + (displacement.z * sample) / samples;
    const feet = world.blockAt(Math.floor(px), y, Math.floor(pz));
    const head = world.blockAt(Math.floor(px), y + 1, Math.floor(pz));
    if (sample > 0 && isSafeSupport(feet) && isSafeSupport(head)) return true;
    for (let x = Math.floor(px - 0.3); x <= Math.floor(px + 0.3); x++)
      for (let z = Math.floor(pz - 0.3); z <= Math.floor(pz + 0.3); z++) {
        if (isSafeSupport(world.blockAt(x, y, z)) && isSafeSupport(world.blockAt(x, y + 1, z))) continue;
        if (
          !isSafeSupport(world.blockAt(x, y - 1, z)) ||
          !isPassable(world.blockAt(x, y, z)) ||
          !isHeadPassable(world.blockAt(x, y + 1, z))
        )
          return false;
      }
  }
  return true;
}

export function safeSupportingCell(world: WorldView, position: Position3): BlockPosition | null {
  const { y } = navigationFeet(position, true);
  let nearest: BlockPosition | null = null;
  const distance = (at: BlockPosition) => Math.hypot(at.x + 0.5 - position.x, at.z + 0.5 - position.z);
  for (let x = Math.floor(position.x - 0.3); x < position.x + 0.3; x++)
    for (let z = Math.floor(position.z - 0.3); z < position.z + 0.3; z++) {
      const floor = world.blockAt(x, y - 1, z);
      if (
        floor.kind !== "loaded" ||
        floor.traits.damaging ||
        floor.traits.liquid === "lava" ||
        !isPassable(world.blockAt(x, y, z)) ||
        !isHeadPassable(world.blockAt(x, y + 1, z))
      )
        return null;
      const at = { x, y, z };
      if (isSafeSupport(floor) && (!nearest || distance(at) < distance(nearest))) nearest = at;
    }
  return nearest;
}

const THIN_BLOCK_HEIGHT = 0.125;

const FLOOR_HEIGHT_DEFICIT = 0.125;

export function navigationFeet(position: Position3, onGround: boolean): BlockPosition {
  return blockPosition({ ...position, y: position.y + (onGround ? FLOOR_HEIGHT_DEFICIT : 0) });
}

export interface BlockGeometry {
  readonly passable: boolean;
  readonly headPassable: boolean;
  readonly solid: boolean;
  readonly thin: boolean;
  readonly standableTop: boolean;
  readonly safeSupport: boolean;
  readonly fullCube: boolean;
}

function collisionHeight(shapes: readonly CollisionBox[]): number {
  let highest = 0;
  for (const box of shapes) if (box.maxY > highest) highest = box.maxY;
  return highest;
}

export function describeBlockGeometry(traits: BlockTraits, shapes: readonly CollisionBox[]): BlockGeometry {
  const hasCollision = !traits.empty && traits.liquid === null && shapes.length > 0;
  const height = collisionHeight(shapes);
  const thin = hasCollision && height <= THIN_BLOCK_HEIGHT;
  const solid = hasCollision && !thin;
  const passable =
    traits.liquid !== "lava" &&
    !traits.damaging &&
    ((traits.empty && traits.liquid === null) ||
      (traits.liquid === "water" && traits.liquidSource) ||
      traits.climbable ||
      (traits.openable && traits.open) ||
      thin);
  const headPassable = passable && !thin;
  const standableTop =
    solid &&
    !traits.climbable &&
    !traits.yielding &&
    (height === 1 ||
      (height < 1 &&
        height >= 1 - FLOOR_HEIGHT_DEFICIT &&
        shapes.some(
          (box) => box.maxY === height && box.minX === 0 && box.minZ === 0 && box.maxX === 1 && box.maxZ === 1,
        )));
  const safeSupport = (standableTop || traits.climbable) && !traits.damaging;
  const box = shapes[0];
  const fullCube =
    hasCollision &&
    shapes.length === 1 &&
    box !== undefined &&
    box.minX === 0 &&
    box.minY === 0 &&
    box.minZ === 0 &&
    box.maxX === 1 &&
    box.maxY === 1 &&
    box.maxZ === 1;
  return Object.freeze({ passable, headPassable, solid, thin, standableTop, safeSupport, fullCube });
}

export const GEOMETRY_PASSABLE = 1;
export const GEOMETRY_HEAD_PASSABLE = 2;
export const GEOMETRY_SOLID = 4;
export const GEOMETRY_THIN = 8;
export const GEOMETRY_STANDABLE_TOP = 16;
export const GEOMETRY_SAFE_SUPPORT = 32;
export const GEOMETRY_FULL_CUBE = 64;
export const TRAIT_WATER = 128;
export const TRAIT_LAVA = 256;
export const TRAIT_LIQUID_SOURCE = 512;
export const TRAIT_FALLING = 1024;
export const TRAIT_CLIMBABLE = 2048;
export const TRAIT_OPENABLE = 4096;
export const TRAIT_EMPTY = 8192;
export const TRAIT_DAMAGING = 16384;
const TRAIT_LIQUID = TRAIT_WATER | TRAIT_LAVA;

export function observationBits(geometry: BlockGeometry, traits: BlockTraits): number {
  return (
    (geometry.passable ? GEOMETRY_PASSABLE : 0) |
    (geometry.headPassable ? GEOMETRY_HEAD_PASSABLE : 0) |
    (geometry.solid ? GEOMETRY_SOLID : 0) |
    (geometry.thin ? GEOMETRY_THIN : 0) |
    (geometry.standableTop ? GEOMETRY_STANDABLE_TOP : 0) |
    (geometry.safeSupport ? GEOMETRY_SAFE_SUPPORT : 0) |
    (geometry.fullCube ? GEOMETRY_FULL_CUBE : 0) |
    (traits.liquid === "water" ? TRAIT_WATER : 0) |
    (traits.liquid === "lava" ? TRAIT_LAVA : 0) |
    (traits.liquidSource ? TRAIT_LIQUID_SOURCE : 0) |
    (traits.falling ? TRAIT_FALLING : 0) |
    (traits.climbable ? TRAIT_CLIMBABLE : 0) |
    (traits.openable ? TRAIT_OPENABLE : 0) |
    (traits.empty ? TRAIT_EMPTY : 0) |
    (traits.damaging ? TRAIT_DAMAGING : 0)
  );
}

export function isWater(block: BlockObservation): boolean {
  return (block.bits & TRAIT_WATER) !== 0;
}

export function isLiquid(block: BlockObservation): boolean {
  return (block.bits & TRAIT_LIQUID) !== 0;
}

export function isDry(block: BlockObservation): boolean {
  return block.kind === "loaded" && (block.bits & TRAIT_LIQUID) === 0 && !block.traits.waterlogged;
}

export function isFalling(block: BlockObservation): boolean {
  return (block.bits & TRAIT_FALLING) !== 0;
}

export function isClimbable(block: BlockObservation): boolean {
  return (block.bits & TRAIT_CLIMBABLE) !== 0;
}

export function isSolid(block: BlockObservation): boolean {
  return (block.bits & GEOMETRY_SOLID) !== 0;
}

export function isPassable(block: BlockObservation): boolean {
  return (block.bits & GEOMETRY_PASSABLE) !== 0;
}

export function isHeadPassable(block: BlockObservation): boolean {
  return (block.bits & GEOMETRY_HEAD_PASSABLE) !== 0;
}

export function isStandableTop(block: BlockObservation): boolean {
  return (block.bits & GEOMETRY_STANDABLE_TOP) !== 0;
}

export function isSafeSupport(block: BlockObservation): boolean {
  return (block.bits & GEOMETRY_SAFE_SUPPORT) !== 0;
}

export function hasUnstableFallingSupport(blockAt: WorldView["blockAt"], x: number, y: number, z: number): boolean {
  let block = blockAt(x, y, z);
  if (!isFalling(block)) return false;
  do {
    block = blockAt(x, --y, z);
  } while (isFalling(block));
  return !isStandableTop(block);
}
