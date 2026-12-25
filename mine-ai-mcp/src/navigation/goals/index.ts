import { isDry, isHeadPassable, navigationFeet } from "../world/block-geometry.js";
import { stanceReachesItem, withinItemPickupReach } from "../world/item-geometry.js";
import {
  samePosition,
  type BlockPosition,
  type EntityObservation,
  type NavigationObservation,
} from "../world/world.js";
import type { Goal, GoalEndPredicate, ResolvedGoal } from "./goal.js";
import type { PlanningNode, GeneratedMovement } from "../movements/catalogue.js";
type Distance = (position: BlockPosition) => number;
type Satisfaction = (position: BlockPosition) => boolean;

function staticGoal(name: string, distance: Distance, isSatisfied: Satisfaction): Goal {
  return {
    resolve: () => ({
      kind: "active",
      revision: name,
      heuristic: (node) => distance(node.feet),
      isSatisfied: (node) => isSatisfied(node.feet),
    }),
  };
}

function horizontalDistance(left: BlockPosition, right: BlockPosition): number {
  const dx = left.x - right.x;
  const dz = left.z - right.z;
  return Math.sqrt(dx * dx + dz * dz);
}

export const HORIZONTAL_TICKS_PER_BLOCK = 4;
export const ASCENT_TICKS_PER_BLOCK = 8;
export const DESCENT_TICKS_PER_BLOCK = 4.5;

function ticksToReach(from: BlockPosition, to: BlockPosition, range = 0): number {
  const distance = spatialDistance(from, to);
  if (distance <= range) return 0;
  const scale = (distance - range) / distance;
  const ascent = Math.max(0, (to.y - from.y) * scale);
  const descent = Math.max(0, (from.y - to.y) * scale);
  const horizontal = horizontalDistance(to, from) * scale;
  return horizontal * HORIZONTAL_TICKS_PER_BLOCK + ascent * ASCENT_TICKS_PER_BLOCK + descent * DESCENT_TICKS_PER_BLOCK;
}

function spatialDistance(left: BlockPosition, right: BlockPosition): number {
  const dx = left.x - right.x;
  const dy = left.y - right.y;
  const dz = left.z - right.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function targetName(kind: string, target: BlockPosition, range?: number): string {
  const suffix = range === undefined ? "" : `:${range}`;
  return `${kind}:${target.x},${target.y},${target.z}${suffix}`;
}

export function exactBlockGoal(target: BlockPosition): Goal {
  const name = targetName("block", target);
  return staticGoal(
    name,
    (position) => ticksToReach(position, target),
    (position) => spatialDistance(position, target) === 0,
  );
}

export function nearGoal(target: BlockPosition, range: number): Goal {
  const name = targetName("near", target, range);
  return staticGoal(
    name,
    (position) => ticksToReach(position, target, range),
    (position) => spatialDistance(position, target) <= range,
  );
}

export function nearXzGoal(target: Pick<BlockPosition, "x" | "z">, range: number): Goal {
  const point = { x: target.x, y: 0, z: target.z };
  const name = targetName("near-xz", point, range);
  return staticGoal(
    name,
    (position) => Math.max(0, horizontalDistance(position, point) - range) * HORIZONTAL_TICKS_PER_BLOCK,
    (position) => horizontalDistance(position, point) <= range,
  );
}

export function advanceGoal(
  start: Readonly<{ x: number; z: number }>,
  heading: Readonly<{ x: number; z: number }>,
  distance: number,
): Goal {
  const name = `advance:${start.x.toFixed(1)},${start.z.toFixed(1)}>${heading.x.toFixed(3)},${heading.z.toFixed(3)}:${distance}`;
  const advanced = (position: BlockPosition) =>
    (position.x + 0.5 - start.x) * heading.x + (position.z + 0.5 - start.z) * heading.z;
  return staticGoal(
    name,
    (position) => Math.max(0, distance - advanced(position)) * HORIZONTAL_TICKS_PER_BLOCK,
    (position) => advanced(position) >= distance,
  );
}

function occupancyCells(target: BlockPosition, levels: number): readonly BlockPosition[] {
  return Array.from({ length: levels }, (_unused, below) => ({ x: target.x, y: target.y - below, z: target.z }));
}

function occupies(position: BlockPosition, target: BlockPosition, levels: number): boolean {
  return position.x === target.x && position.z === target.z && position.y <= target.y && position.y > target.y - levels;
}

export function occupyGoal(target: BlockPosition, levels: 2 | 3): Goal {
  const cells = occupancyCells(target, levels);
  const name = targetName(`occupy-${levels}`, target);
  return staticGoal(
    name,
    (position) => {
      let closest = Number.POSITIVE_INFINITY;
      for (const cell of cells) closest = Math.min(closest, ticksToReach(position, cell));
      return closest;
    },
    (position) => occupies(position, target, levels),
  );
}

export function anyGoal(goals: readonly Goal[]): Goal {
  return {
    resolve(observation) {
      const resolved = goals.map((goal) => goal.resolve(observation));
      const invalid = resolved.find((candidate) => candidate.kind === "invalid");
      const active = resolved.filter(
        (candidate): candidate is Extract<ResolvedGoal, { kind: "active" }> => candidate.kind === "active",
      );
      if (invalid?.kind === "invalid" && active.length === 0) return invalid;
      const revision = `any(${active.map((candidate) => candidate.revision).join("|")})`;
      return {
        kind: "active",
        revision,
        heuristic: (node) => {
          let closest = Number.POSITIVE_INFINITY;
          for (const candidate of active) closest = Math.min(closest, candidate.heuristic(node));
          return closest;
        },
        isSatisfied: (node, world) => active.some((candidate) => candidate.isSatisfied(node, world)),
        ...(active.some((candidate) => candidate.finish) &&
          ({
            finish: (state, context, digContext) => {
              let cheapest: GeneratedMovement | null = null;
              for (const candidate of active) {
                const finish = candidate.finish?.(state, context, digContext);
                if (finish && (cheapest === null || finish.cost < cheapest.cost)) cheapest = finish;
              }
              return cheapest;
            },
          } satisfies Partial<Extract<ResolvedGoal, { kind: "active" }>>)),
      };
    },
  };
}

export function customGoal(
  revision: string,
  isSatisfied: GoalEndPredicate,
  heuristic: (node: PlanningNode, observation: NavigationObservation) => number = () => 0,
): Goal {
  return {
    resolve(observation) {
      return {
        kind: "active",
        revision,
        heuristic: (node) => heuristic(node, observation),
        isSatisfied: (node) => isSatisfied(node, observation),
      };
    },
  };
}

export function headOutOfLiquidGoal(): Goal {
  return {
    resolve: () => ({
      kind: "active",
      revision: "head-out-of-liquid",
      heuristic: () => 0,
      isSatisfied: (node, world) => {
        const head = world.blockAt(node.feet.x, node.feet.y + 1, node.feet.z);
        return isDry(head) && isHeadPassable(head);
      },
    }),
  };
}

export interface EntityReference {
  readonly id: number;
}

function entityRevision(entity: Pick<EntityObservation, "id" | "position">): string {
  const cell = `${Math.floor(entity.position.x)},${Math.floor(entity.position.y)},${Math.floor(entity.position.z)}`;
  return `entity:${entity.id}:${cell}`;
}

export function nearEntityGoal(entity: EntityReference, range: number): Goal {
  return {
    resolve(observation) {
      const target = observation.entities.get(entity.id);
      if (!target) return { kind: "invalid", observation: `Entity ${entity.id} is not currently observed.` };
      const current = navigationFeet(observation.position, observation.stance === "supported");
      const positionAt = (feet: BlockPosition) =>
        samePosition(feet, current) ? observation.position : { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 };
      const distanceAt = (feet: BlockPosition) => {
        const position = positionAt(feet);
        return Math.hypot(
          position.x - target.position.x,
          position.y - target.position.y,
          position.z - target.position.z,
        );
      };
      return {
        kind: "active",
        revision: `near:${range}:entity:${entity.id}:${target.position.x},${target.position.y},${target.position.z}:${current.x},${current.y},${current.z}:${distanceAt(current) <= range}`,
        isSatisfied: (node) => distanceAt(node.feet) <= range,
        heuristic: (node) => ticksToReach(positionAt(node.feet), target.position, range),
      };
    },
  };
}

export function safeFromEntitiesGoal(
  entities: readonly Pick<EntityObservation, "id" | "position">[],
  range: number,
): Goal {
  if (range < 0 || !Number.isFinite(range))
    throw new RangeError("Safe entity range must be a finite non-negative number.");
  const known = [...new Map(entities.map((entity) => [entity.id, entity])).values()].sort((a, b) => a.id - b.id);
  return {
    resolve(observation) {
      const threats = known.map((lastSeen) => observation.entities.get(lastSeen.id) ?? lastSeen);
      const revision = `safe-from:${range}:${threats.map(entityRevision).join("|")}`;
      const shortfall = (position: BlockPosition): number => {
        let largest = 0;
        for (const threat of threats) {
          largest = Math.max(largest, range - spatialDistance(position, threat.position));
        }
        return Math.max(0, largest);
      };
      return {
        kind: "active",
        revision,
        heuristic: (node) => shortfall(node.feet) * HORIZONTAL_TICKS_PER_BLOCK,
        isSatisfied: (node) => shortfall(node.feet) === 0,
      };
    },
  };
}

export function itemPickupGoal(entity: EntityReference): Goal {
  return {
    resolve(observation) {
      const target = observation.entities.get(entity.id);
      if (!target) return { kind: "invalid", observation: `Entity ${entity.id} is not currently observed.` };
      const cell = {
        x: Math.floor(target.position.x),
        y: Math.floor(target.position.y),
        z: Math.floor(target.position.z),
      };
      const touching = withinItemPickupReach(observation.position, target);
      return {
        kind: "active",
        revision: `item:${entityRevision(target)}:${touching}`,
        heuristic: (node) =>
          touching ? 0 : Math.min(...occupancyCells(cell, 2).map((level) => ticksToReach(node.feet, level))),
        isSatisfied: (node) => touching || occupies(node.feet, cell, 2) || stanceReachesItem(node.feet, target),
      };
    },
  };
}
