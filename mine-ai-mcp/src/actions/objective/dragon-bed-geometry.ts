import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { fullProtectionBlock } from "../../survival/positioning/combat/build-protection.js";
import { asVec3, type CollisionBox } from "../../utils/geometry.js";
import { visibleBlockAim, type BlockRaycaster } from "../../world/block-visibility.js";
import { USE_RAY_REACH } from "../../world/liquid.js";

export function rayCell(world: BlockRaycaster, from: Vec3, delta: Vec3, distance: number): Vec3 | null {
  const hit = world.raycast(from, delta.normalize(), distance);
  return hit && asVec3("position" in hit ? hit.position : hit);
}

export function blastResistant(block: ReturnType<Bot["blockAt"]>): boolean {
  return (block?.name === "obsidian" || block?.name === "bedrock") && fullProtectionBlock(block);
}

export function protectedBedBlast(world: { world: BlockRaycaster; blockAt: Bot["blockAt"] }, feet: Vec3, blast: Vec3): boolean {
  for (const x of [-0.32, -0.26, 0.01, 0.28, 0.32]) {
    for (const y of [0, 0.39, 0.78, 1.17, 1.56, 1.85]) {
      for (const z of [-0.32, -0.26, 0.01, 0.28, 0.32]) {
        const from = feet.offset(x, y, z);
        const delta = blast.minus(from), distance = delta.norm();
        if (distance <= 0.02) return false;
        const cell = rayCell(world.world, from, delta, distance - 0.01);
        if (!cell || !blastResistant(world.blockAt(cell))) return false;
      }
    }
  }
  return true;
}

export function bedAim(world: BlockRaycaster, eye: Vec3, cell: Vec3, shapes: readonly CollisionBox[]): Vec3 | null {
  const hitsBed = (point: Vec3) => rayCell(world, eye, point.minus(eye), USE_RAY_REACH)?.equals(cell);
  const center = cell.offset(0.5, 0.5, 0.5);
  if (hitsBed(center)) return center;
  const face = visibleBlockAim(world, eye, cell, USE_RAY_REACH, shapes);
  if (face) return face;
  const from = eye.minus(cell);
  const near = (value: number, low: number, high: number) => Math.max(low + 0.01, Math.min(high - 0.01, value));
  for (const shape of shapes) {
    const x = near(from.x, shape.minX, shape.maxX), z = near(from.z, shape.minZ, shape.maxZ);
    for (const y of [shape.minY + 0.01, shape.maxY - 0.01]) {
      const edge = cell.offset(x, y, z);
      if (hitsBed(edge)) return edge;
    }
  }
  return null;
}
