import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3 } from "../../../utils/index.js";
import {
  findPlacementSupport,
  isAir,
  isReplaceableForPlacement,
  type BlockPlacement,
  type BlockPlacementResult,
  type WorldBlock,
} from "../../../world/index.js";
import { anyGoal, nearGoal } from "../../goals/index.js";
import { describeCalculationFailure } from "../../orchestration/process-events.js";
import { packKey, samePosition, type Position3 } from "../../world/world.js";
import type { BlockPosition } from "../../../utils/geometry.js";
import type { BreakBlockInPlace } from "../../execution/in-place-break.js";
import type { Goal } from "../../goals/goal.js";
import type { MovementPolicy } from "../../movements/policy.js";
import type { Navigate, NavigationResult } from "../../navigate.js";
import { navigationFeet } from "../../world/block-geometry.js";

export const BUILD_REACH = 4;

const ENCLOSURE_MARGIN = 3;

const IDLE_PASSES = 2;

const REFRESH_MS = 250;

const NEIGHBOURS = [
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 1, 0),
  new Vec3(0, -1, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
] as const;

export interface BuildCell {
  readonly position: BlockPosition;
  readonly blockName: string;
}

export type BuildCellState =
  | { readonly kind: "correct" }
  | { readonly kind: "placeable"; readonly support: WorldBlock; readonly face: Vec3 }
  | { readonly kind: "diggable"; readonly holds: string }
  | { readonly kind: "blocked"; readonly holds: string }
  | { readonly kind: "unloaded" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "not_carried" }
  | { readonly kind: "would_enclose" }
  | { readonly kind: "occupied" }
  | { readonly kind: "refused"; readonly reason: string };

export interface BuildRequest {
  readonly cells: readonly BuildCell[];
  readonly removeWrongBlocks: boolean;
  readonly movements: (protectedCells: ReadonlySet<number>) => MovementPolicy;
  readonly route: Navigate;
  readonly breakInPlace: BreakBlockInPlace;
  readonly canSeeDig: (target: BlockPosition, standing: Position3) => boolean;
  readonly place: (placement: BlockPlacement) => Promise<BlockPlacementResult>;
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
}

export interface BuildResult {
  readonly status: "complete" | "stopped";
  readonly reason: string | null;
  readonly placed: number;
  readonly dug: number;
  readonly passes: number;
  readonly cells: readonly { readonly cell: BuildCell; readonly state: BuildCellState }[];
}

const keyOf = (position: BlockPosition) => packKey(position.x, position.y, position.z);
const isSolid = (block: WorldBlock | null): boolean => block?.boundingBox === "block";

function feetOf(bot: Bot): Vec3 {
  return bot.entity.position.floored();
}

function withinReach(bot: Bot, position: BlockPosition): boolean {
  return feetOf(bot).distanceTo(asVec3(position)) <= BUILD_REACH;
}

export function enclosesBot(
  bot: Bot,
  feet: Vec3,
  filled: ReadonlySet<number>,
  bounds: { readonly min: Vec3; readonly max: Vec3 },
): boolean {
  const min = bounds.min.offset(-ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN, -ENCLOSURE_MARGIN);
  const max = bounds.max.offset(ENCLOSURE_MARGIN, ENCLOSURE_MARGIN, ENCLOSURE_MARGIN);
  const blocked = (position: Vec3) => filled.has(keyOf(position)) || isSolid(bot.blockAt(position));
  if (blocked(feet)) return true;
  const seen = new Set<number>([keyOf(feet)]);
  const queue = [feet];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const step of NEIGHBOURS) {
      const next = current.plus(step);
      if (next.x < min.x || next.y < min.y || next.z < min.z || next.x > max.x || next.y > max.y || next.z > max.z) {
        return false;
      }
      const key = keyOf(next);
      if (seen.has(key) || blocked(next)) continue;
      seen.add(key);
      queue.push(next);
    }
  }
  return true;
}

function boundsOf(cells: readonly BuildCell[]): { min: Vec3; max: Vec3 } {
  const min = new Vec3(Infinity, Infinity, Infinity);
  const max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const { position } of cells) {
    min.set(Math.min(min.x, position.x), Math.min(min.y, position.y), Math.min(min.z, position.z));
    max.set(Math.max(max.x, position.x), Math.max(max.y, position.y), Math.max(max.z, position.z));
  }
  return { min, max };
}

function carriedCounts(bot: Bot): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of bot.inventory.items()) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}

class BuildTargeting {
  readonly #states = new Map<number, BuildCellState>();
  readonly #refused = new Map<number, string>();
  readonly protectedCells = new Set<number>();
  readonly #bounds: { readonly min: Vec3; readonly max: Vec3 };
  #refreshedAtMs = Number.NEGATIVE_INFINITY;
  placed = 0;
  dug = 0;
  passes = 0;

  constructor(
    private readonly bot: Bot,
    private readonly request: BuildRequest,
  ) {
    this.#bounds = boundsOf(request.cells);
  }

  get progress(): number {
    return this.placed + this.dug + this.#refused.size;
  }

  refuse(cell: BuildCell, reason: string): void {
    this.#refused.set(keyOf(cell.position), reason);
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  refuseClosest(position: BlockPosition, reason: string): boolean {
    const origin = asVec3(position);
    let closest: BuildCell | null = null;
    for (const target of this.targets()) {
      if (
        closest === null ||
        asVec3(target.position).distanceSquared(origin) < asVec3(closest.position).distanceSquared(origin)
      )
        closest = target;
    }
    if (closest === null) return false;
    this.refuse(closest, reason);
    return true;
  }

  refresh(): void {
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
    this.states();
  }

  states(now = Date.now()): ReadonlyMap<number, BuildCellState> {
    if (now - this.#refreshedAtMs < REFRESH_MS) return this.#states;
    const bot = this.bot;
    const feet = feetOf(bot);
    const head = feet.offset(0, 1, 0);
    const carried = carriedCounts(bot);

    this.#states.clear();
    this.protectedCells.clear();
    for (const cell of this.request.cells) {
      if (cell.blockName === "air") continue;
      const block = bot.blockAt(asVec3(cell.position));
      if (block?.name === cell.blockName) this.protectedCells.add(keyOf(cell.position));
    }
    for (const cell of this.request.cells) {
      this.#states.set(keyOf(cell.position), this.classify(cell, feet, head, carried));
    }
    this.#refreshedAtMs = Date.now();
    return this.#states;
  }

  private classify(cell: BuildCell, feet: Vec3, head: Vec3, carried: ReadonlyMap<string, number>): BuildCellState {
    const position = asVec3(cell.position);
    const block = this.bot.blockAt(position);
    if (block === null) return { kind: "unloaded" };
    if (block.name === cell.blockName || (cell.blockName === "air" && isAir(block))) return { kind: "correct" };
    const refused = this.#refused.get(keyOf(cell.position));
    if (refused !== undefined) return { kind: "refused", reason: refused };
    if (cell.blockName === "air") return { kind: "diggable", holds: block.name };
    if (!isReplaceableForPlacement(block)) {
      return this.request.removeWrongBlocks
        ? { kind: "diggable", holds: block.name }
        : { kind: "blocked", holds: block.name };
    }
    if (position.equals(feet) || position.equals(head)) return { kind: "occupied" };
    const placement = findPlacementSupport(this.bot, position);
    if (!placement) return { kind: "unsupported" };
    if ((carried.get(cell.blockName) ?? 0) === 0) return { kind: "not_carried" };
    const after = new Set(this.protectedCells);
    after.add(keyOf(cell.position));
    if (enclosesBot(this.bot, feet, after, this.#bounds)) return { kind: "would_enclose" };
    return { kind: "placeable", support: placement.support, face: placement.face };
  }

  stateOf(cell: BuildCell): BuildCellState {
    return this.states().get(keyOf(cell.position)) ?? { kind: "unloaded" };
  }

  canWorkFrom(cell: BuildCell, standing: Position3): boolean {
    return this.stateOf(cell).kind !== "diggable" || this.request.canSeeDig(cell.position, standing);
  }

  wrong(): readonly BuildCell[] {
    return this.request.cells.filter((cell) => this.stateOf(cell).kind !== "correct");
  }

  targets(): readonly BuildCell[] {
    const from = this.bot.entity.position;
    return this.request.cells
      .filter((cell) => {
        const kind = this.stateOf(cell).kind;
        return kind === "placeable" || kind === "diggable" || kind === "unloaded";
      })
      .sort(
        (left, right) =>
          left.position.y - right.position.y ||
          asVec3(left.position).distanceTo(from) - asVec3(right.position).distanceTo(from),
      );
  }

  standingInStructure(): boolean {
    return this.request.cells.some((cell) => this.stateOf(cell).kind === "occupied");
  }

  onlyEnclosing(): boolean {
    return (
      this.targets().length === 0 && this.request.cells.some((cell) => this.stateOf(cell).kind === "would_enclose")
    );
  }

  clearOfStructureGoal(): Goal {
    const needed = new Set(
      this.request.cells
        .filter((cell) => cell.blockName !== "air" && this.stateOf(cell).kind !== "correct")
        .map((cell) => keyOf(cell.position)),
    );
    const revision = `clear-of-structure:${[...needed].join("|")}`;
    return {
      resolve: () => ({
        kind: "active",
        revision,
        heuristic: () => 0,
        isSatisfied: ({ feet }) =>
          !needed.has(packKey(feet.x, feet.y, feet.z)) && !needed.has(packKey(feet.x, feet.y + 1, feet.z)),
      }),
    };
  }

  outsideGoal(): Goal {
    const feet = feetOf(this.bot);
    return nearGoal({ x: this.#bounds.max.x + 2, y: feet.y, z: this.#bounds.max.z + 2 }, 2);
  }

  private workGoal(target: BuildCell): Goal {
    const approach = nearGoal(target.position, BUILD_REACH);
    return {
      resolve: (observation) => {
        const spatial = approach.resolve(observation);
        if (spatial.kind === "invalid" || this.stateOf(target).kind !== "diggable") return spatial;
        const here = navigationFeet(observation.position, observation.stance === "supported");
        return {
          ...spatial,
          revision: `visible-dig:${spatial.revision}`,
          isSatisfied: (node, world) =>
            spatial.isSatisfied(node, world) &&
            this.canWorkFrom(
              target,
              samePosition(node.feet, here)
                ? observation.position
                : { x: node.feet.x + 0.5, y: node.feet.y, z: node.feet.z + 0.5 },
            ),
        };
      },
    };
  }

  goal(): Goal {
    return {
      resolve: (observation) => {
        const targets = this.targets();
        if (targets.length === 0) return { kind: "invalid", observation: "No workable cell remains." } as const;
        return anyGoal(targets.map((target) => this.workGoal(target))).resolve(observation);
      },
    };
  }

  identity(): string {
    return this.targets()
      .map((target) => keyOf(target.position))
      .join("|");
  }

  result(status: BuildResult["status"], reason: string | null): BuildResult {
    this.refresh();
    return {
      status,
      reason,
      placed: this.placed,
      dug: this.dug,
      passes: this.passes,
      cells: this.request.cells.map((cell) => ({ cell, state: this.stateOf(cell) })),
    };
  }
}

async function workInReach(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  signal?: AbortSignal,
): Promise<boolean> {
  let worked = false;
  targeting.refresh();
  for (;;) {
    signal?.throwIfAborted();
    if (request.stopSignal?.aborted) return worked;
    const target = targeting
      .targets()
      .find((cell) => withinReach(bot, cell.position) && targeting.canWorkFrom(cell, bot.entity.position));
    if (!target) return worked;
    const state = targeting.stateOf(target);
    if (state.kind === "diggable") {
      const dug = await request.breakInPlace({ movements, position: target.position, signal });
      if (dug.status === "broken") targeting.dug += 1;
      else targeting.refuse(target, dug.reason);
    } else if (state.kind === "placeable") {
      const item = bot.inventory.items().find((candidate) => candidate.name === target.blockName)!;
      const placed = await request.place({
        item,
        support: state.support,
        face: state.face,
        expectedCells: [target.position],
        matches: (block) => block.name === target.blockName,
        signal,
      });
      if (placed.kind === "placed") targeting.placed += 1;
      else targeting.refuse(target, placed.error);
    } else {
      return worked;
    }
    worked = true;
    targeting.refresh();
  }
}

export async function build(bot: Bot, request: BuildRequest): Promise<BuildResult> {
  const targeting = new BuildTargeting(bot, request);
  const movements = request.movements(targeting.protectedCells);
  let idlePasses = 0;
  let stepOutStalls = 0;

  for (;;) {
    request.signal?.throwIfAborted();
    if (request.stopSignal?.aborted) return targeting.result("stopped", String(request.stopSignal.reason));
    targeting.passes += 1;
    targeting.refresh();
    if (targeting.wrong().length === 0) return targeting.result("complete", null);
    const progressBefore = targeting.progress;

    if (targeting.standingInStructure() || targeting.onlyEnclosing()) {
      const goal = targeting.standingInStructure() ? targeting.clearOfStructureGoal() : targeting.outsideGoal();
      const before = feetOf(bot);
      const exit = await request.route({ movements, goal, signal: request.signal, stopSignal: request.stopSignal });
      if (exit.status === "stopped") {
        return targeting.result("stopped", `could not step out of the structure: ${exit.reason}`);
      }
      stepOutStalls = feetOf(bot).equals(before) ? stepOutStalls + 1 : 0;
      if (stepOutStalls >= IDLE_PASSES) {
        return targeting.result("stopped", `could not step out of the structure: ${IDLE_PASSES} step-out routes ended where they began`);
      }
      continue;
    }

    if (await workInReach(bot, request, targeting, movements, request.signal)) {
      idlePasses = 0;
      continue;
    }
    if (targeting.targets().length === 0) return targeting.result("stopped", null);

    const routed = targeting.identity();
    const route = await runRoute(bot, request, targeting, movements);
    if (route.status === "stopped") {
      targeting.refresh();
      if (request.stopSignal?.aborted) return targeting.result("stopped", String(request.stopSignal.reason));
      if (targeting.identity() === routed && !targeting.refuseClosest(feetOf(bot), route.reason)) {
        return targeting.result("stopped", route.reason);
      }
    }

    idlePasses = targeting.progress === progressBefore ? idlePasses + 1 : 0;
    if (idlePasses >= IDLE_PASSES) {
      return targeting.result("stopped", `${IDLE_PASSES} passes changed nothing; last route ${route.status}`);
    }
  }
}

async function runRoute(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
): Promise<NavigationResult> {
  return request.route({
    movements,
    goal: targeting.goal(),
    onArrival: async ({ signal }) => {
      if (!(await workInReach(bot, request, targeting, movements, signal))) return { kind: "completed" };
      targeting.refresh();
      const more = targeting.targets().length > 0 && !targeting.standingInStructure();
      return more ? { kind: "continue" } : { kind: "completed" };
    },
    onCalculationFailure: async ({ failure, observation }) => {
      targeting.refuseClosest(observation.position, describeCalculationFailure(failure));
      targeting.refresh();
      return targeting.targets().length > 0 ? { kind: "continue" } : { kind: "completed" };
    },
    signal: request.signal,
    stopSignal: request.stopSignal,
  });
}
