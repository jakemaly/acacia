import type { BlockPosition, CollisionBox, Position3 } from "../../utils/geometry.js";
import { type BlockGeometry, describeBlockGeometry, observationBits } from "./block-geometry.js";

export type { Position3 };
export type { BlockPosition, CollisionBox };

export interface BlockTraits {
  readonly empty: boolean;
  readonly liquid: "water" | "lava" | null;
  readonly liquidSource: boolean;
  readonly waterlogged: boolean;
  readonly waterloggable: boolean;
  readonly climbable: boolean;
  readonly openable: boolean;
  readonly open: boolean;
  readonly activationGroup: string | null;
  readonly upperHalf: boolean;
  readonly falling: boolean;
  readonly yielding: boolean;
  readonly damaging: boolean;
  readonly liquidUseObstruction?: boolean;
  readonly interactive: boolean;
  readonly parkourTakeoff: "normal" | "short" | "prohibited";
  readonly safeToBreak: boolean;
}

export type BlockObservation =
  | {
      readonly kind: "loaded";
      readonly stateId: number;
      readonly collisionShapes: readonly CollisionBox[];
      readonly traits: BlockTraits;
      readonly geometry: BlockGeometry;
      readonly bits: number;
    }
  | { readonly kind: "unloaded"; readonly bits: 0 };

export type LoadedBlock = Extract<BlockObservation, { readonly kind: "loaded" }>;

export const UNLOADED: BlockObservation = Object.freeze({ kind: "unloaded", bits: 0 });

export function loadedObservation(
  stateId: number,
  collisionShapes: readonly CollisionBox[],
  traits: BlockTraits,
): LoadedBlock {
  const geometry = describeBlockGeometry(traits, collisionShapes);
  return Object.freeze({
    kind: "loaded",
    stateId,
    collisionShapes,
    traits,
    geometry,
    bits: observationBits(geometry, traits),
  });
}

export function activationGroupAt(block: BlockObservation, position: BlockPosition): string | null {
  if (block.kind !== "loaded" || block.traits.activationGroup === null) return null;
  const y = block.traits.upperHalf ? position.y - 1 : position.y;
  return `${block.traits.activationGroup}:${position.x},${y},${position.z}`;
}

export interface WorldChange {
  readonly position: BlockPosition;
  readonly before: BlockObservation;
  readonly after: BlockObservation;
  readonly worldRevision: number;
}

export interface WorldView {
  blockAt(x: number, y: number, z: number): BlockObservation;
  subscribe(listener: (change: WorldChange) => void): () => void;
  readonly revision: number;
}


const HORIZONTAL_OFFSET = 2 ** 20;
const HORIZONTAL_SPAN = 2 ** 21;
const VERTICAL_OFFSET = 512;
const VERTICAL_SPAN = 2 ** 11;
const X_STRIDE = 2 ** 32;
const Y_STRIDE = HORIZONTAL_SPAN;

export function packKey(x: number, y: number, z: number): number {
  const px = x + HORIZONTAL_OFFSET;
  const py = y + VERTICAL_OFFSET;
  const pz = z + HORIZONTAL_OFFSET;
  if (px < 0 || px >= HORIZONTAL_SPAN || pz < 0 || pz >= HORIZONTAL_SPAN || py < 0 || py >= VERTICAL_SPAN) {
    throw new RangeError(`cell ${x},${y},${z} is outside the packable range`);
  }
  return px * X_STRIDE + py * Y_STRIDE + pz;
}

export function blockKey(position: BlockPosition): number {
  return packKey(position.x, position.y, position.z);
}

export function blockLabel(position: BlockPosition): string {
  return `${position.x},${position.y},${position.z}`;
}

export function blockPosition(position: Position3): BlockPosition {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

export function samePosition(left: BlockPosition, right: BlockPosition): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z;
}

export function offset(position: BlockPosition, x: number, y: number, z: number): BlockPosition {
  return { x: position.x + x, y: position.y + y, z: position.z + z };
}


export interface EntityObservation {
  readonly id: number;
  readonly position: Position3;
  readonly width: number;
  readonly height: number;
}

export interface PlayerState {
  readonly food: number;
  readonly effects: Readonly<Record<string, number>>;
  readonly aquaAffinity: boolean;
}

export const SPRINT_FOOD_MINIMUM = 7;

export interface NavigationObservation {
  readonly player: PlayerState;
  readonly position: Position3;
  readonly dimension: string;
  readonly stance: "supported" | "airborne" | "swimming" | "climbing";
  readonly worldRevision: number;
  readonly resourceRevision: string;
  readonly inventory: ReadonlyMap<number, number>;
  readonly entities: ReadonlyMap<number, EntityObservation>;
}
