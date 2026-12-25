import { Vec3 } from "vec3";
import type { BlockRaycaster } from "../../../world/block-visibility.js";
import type { EntityBody } from "../../../world/entity-geometry.js";
import { projectileContact } from "../../perception/combat/exposure.js";

const FULL_SPEED = 3;
const DRAG = 0.99;
const GRAVITY = 0.05;

export interface BowTrajectory {
  readonly velocity: Vec3;
  readonly points: readonly Vec3[];
  readonly flightTicks: number;
}

export function bowTrajectory(origin: Vec3, target: Vec3, targetVelocity = new Vec3(0, 0, 0), speed = FULL_SPEED): BowTrajectory | null {
  const delta = target.minus(origin);
  if (delta.norm() === 0 || speed <= 0) return null;
  let travel = 0;
  let fall = 0;
  let drag = 1;
  for (let tick = 0; ; tick++) {
    const gravityVelocity = (GRAVITY * (1 - drag)) / (1 - DRAG);
    if (speed * travel - fall < delta.y + targetVelocity.y * tick && speed * drag - gravityVelocity <= targetVelocity.y) return null;
    if (tick >= 120 && targetVelocity.norm() > 0) return null;
    const offset = delta.plus(targetVelocity.scaled(tick)).offset(0, fall, 0);
    const change = targetVelocity.offset(0, gravityVelocity, 0);
    const a = change.dot(change) - speed ** 2 * drag ** 2;
    const b = 2 * (offset.dot(change) - speed ** 2 * travel * drag);
    const c = offset.dot(offset) - speed ** 2 * travel ** 2;
    const discriminant = b * b - 4 * a * c;
    let roots: number[];
    if (a === 0) roots = b === 0 ? [] : [-c / b];
    else if (discriminant < 0) roots = [];
    else {
      const squareRoot = Math.sqrt(discriminant);
      roots = [(-b - squareRoot) / (2 * a), (-b + squareRoot) / (2 * a)];
    }
    const fraction = roots
      .filter((value) => value >= 0 && value <= 1 && tick + value > 0)
      .sort((left, right) => left - right)[0];
    if (fraction !== undefined) {
      const scale = travel + fraction * drag;
      const velocity = offset.plus(change.scaled(fraction)).scaled(1 / scale);
      const points = [origin.clone()];
      let position = origin.clone();
      let motion = velocity.clone();
      for (let step = 0; step < tick; step++) {
        position = position.plus(motion);
        points.push(position);
        motion = motion.scaled(DRAG).offset(0, -GRAVITY, 0);
      }
      if (fraction > 0) points.push(position.plus(motion.scaled(fraction)));
      return { velocity, points, flightTicks: tick + fraction };
    }
    travel += drag;
    fall += gravityVelocity;
    drag *= DRAG;
  }
}

export function bowLaunchSpeed(drawTicks: number): number {
  const charge = Math.max(0, Math.min(drawTicks / 20, 1));
  return FULL_SPEED * (charge * charge + 2 * charge) / 3;
}

export function clearBowTrajectory(
  trajectory: BowTrajectory,
  raycast: (origin: Vec3, direction: Vec3, distance: number) => unknown | null,
): boolean {
  for (let index = 1; index < trajectory.points.length; index++) {
    const from = trajectory.points[index - 1]!;
    const delta = trajectory.points[index]!.minus(from);
    const distance = delta.norm();
    if (distance > 0 && raycast(from, delta.scaled(1 / distance), distance) !== null) return false;
  }
  return true;
}

export function firstBowContact<T extends EntityBody>(world: BlockRaycaster, trajectory: BowTrajectory, bodies: readonly T[]): T | null {
  for (let index = 1; index < trajectory.points.length; index++) {
    const position = trajectory.points[index - 1]!;
    const velocity = trajectory.points[index]!.minus(position);
    const segment = { position, velocity };
    const length = velocity.norm();
    let first: T | null = null;
    let nearest = Infinity;
    let tied = false;
    for (const body of bodies) {
      const hit = projectileContact(world, segment, body, length);
      if (!hit) continue;
      const distance = position.distanceTo(hit);
      if (Math.abs(distance - nearest) < 0.0001) tied = true;
      else if (distance < nearest) {
        first = body;
        nearest = distance;
        tied = false;
      }
    }
    if (first) return tied ? null : first;
  }
  return null;
}
