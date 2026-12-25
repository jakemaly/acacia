import type { ResolvedGoal } from "../goals/goal.js";
import type { PlannedStep, RoutePlan } from "../movements/movement.js";
import { blockKey, packKey } from "../world/world.js";
import { ArrivalFrontier } from "./arrival-frontier.js";
import { NodeStore } from "./node-store.js";
import { OpenSet } from "./open-set.js";
import type { ClosestNodeEvidence, SearchLimitEvidence, PartialRouteCheckpoint, SearchLimits, SearchEvidence } from "./search-result.js";
import type { GenerationContext, MovementCatalogue, PlanningState } from "../movements/catalogue.js";
export type { SearchEvidence } from "./search-result.js";

export type SearchUpdate =
  | { readonly kind: "progress"; readonly evidence: SearchEvidence; readonly checkpoint?: PartialRouteCheckpoint }
  | {
      readonly kind: "segment_ready" | "complete";
      readonly plan: RoutePlan;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | {
      readonly kind: "no_path";
      readonly closest: ClosestNodeEvidence;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | {
      readonly kind: "limit";
      readonly limit: SearchLimitEvidence;
      readonly evidence: SearchEvidence;
      readonly checkpoint?: PartialRouteCheckpoint;
    }
  | { readonly kind: "stale"; readonly evidence: SearchEvidence }
  | { readonly kind: "cancelled"; readonly evidence: SearchEvidence };
export interface PlanningBudget {
  readonly maximumMilliseconds?: number;
  readonly maximumExpansions?: number;
}

const NO_NODE = -1;

const PROGRESS_COEFFICIENTS = [1.5, 2, 2.5, 3, 4, 5, 10] as const;
const MINIMUM_PARTIAL_ROUTE_BLOCKS = 5;

interface ProgressSelection {
  readonly node: number;
  readonly selectedBy: PartialRouteCheckpoint["selectedBy"];
  readonly travelled: boolean;
}

interface Candidate {
  readonly coefficient: number;
  node: number;
  score: number;
}

class PartialRouteCandidates {
  readonly #store: NodeStore;
  readonly #candidates: readonly Candidate[];
  #nearest = NO_NODE;
  #nearestHeuristic = Number.POSITIVE_INFINITY;
  #mostPermissive: { readonly node: number; readonly score: number } | null = null;
  #hasTravelled = false;

  constructor(
    store: NodeStore,
    readonly root: number,
  ) {
    this.#store = store;
    const estimate = store.estimate[root]!;
    this.#candidates = PROGRESS_COEFFICIENTS.map((coefficient) => ({ coefficient, node: root, score: estimate }));
  }

  consider(node: number): void {
    const heuristic = this.#store.heuristic[node]!;
    const cost = this.#store.cost[node]!;
    if (heuristic < this.#nearestHeuristic) {
      this.#nearest = node;
      this.#nearestHeuristic = heuristic;
    }
    const permissiveScore = heuristic + cost / this.#candidates[this.#candidates.length - 1]!.coefficient;
    if (permissiveScore < (this.#mostPermissive?.score ?? Number.POSITIVE_INFINITY)) {
      this.#mostPermissive = { node, score: permissiveScore };
    }
    for (const candidate of this.#candidates) {
      const score = heuristic + cost / candidate.coefficient;
      if (score >= candidate.score) continue;
      candidate.score = score;
      candidate.node = node;
      if (!this.#hasTravelled && this.travelled(node)) this.#hasTravelled = true;
    }
  }

  get hasTravelled(): boolean {
    return this.#hasTravelled;
  }

  travelled(node: number): boolean {
    const from = this.#store.feet(this.root);
    const to = this.#store.feet(node);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    return dx * dx + dy * dy + dz * dz >= MINIMUM_PARTIAL_ROUTE_BLOCKS ** 2;
  }

  select(goal: number, closest: number): ProgressSelection {
    if (goal !== NO_NODE) return { node: goal, selectedBy: "goal", travelled: true };
    const moved = (candidate: Candidate) => this.#store.parent[candidate.node] !== NO_NODE;
    const travelled = this.#candidates.find((candidate) => moved(candidate) && this.travelled(candidate.node));
    if (travelled) return { node: travelled.node, selectedBy: "long_progress", travelled: true };
    const first = this.#candidates.find(moved);
    if (first) return { node: first.node, selectedBy: "progress", travelled: this.travelled(first.node) };
    return { node: closest, selectedBy: "closest", travelled: this.travelled(closest) };
  }

  get nearest(): number {
    return this.#nearest;
  }

  get mostPermissive(): Candidate | null {
    const seen = this.#mostPermissive;
    return seen && { coefficient: this.#candidates[this.#candidates.length - 1]!.coefficient, ...seen };
  }
}

export interface SearchContext extends GenerationContext {
  readonly catalogue: MovementCatalogue;
}

interface SearchOptions {
  readonly id: string;
  readonly start: PlanningState;
  readonly goal: Extract<ResolvedGoal, { kind: "active" }>;
  readonly context: SearchContext;
  readonly limits?: SearchLimits;
  readonly now?: () => number;
}

function digContextAt(options: SearchOptions, state: PlanningState) {
  const { x, y, z } = state.node.feet;
  const head = state.overlay.blockAt(options.context.world, x, y + 1, z);
  const below = state.overlay.blockAt(options.context.world, x, y - 1, z);
  return {
    submergedAtEyes: head.kind === "loaded" && head.traits.liquid === "water",
    onGround: below.kind === "loaded" && !below.traits.empty && below.traits.liquid === null,
    aquaAffinity: options.context.player.aquaAffinity,
    effects: options.context.player.effects,
  };
}

function routeNodes(store: NodeStore, node: number): readonly number[] {
  const nodes: number[] = [];
  let cursor = node;
  while (store.parent[cursor] !== NO_NODE) {
    nodes.push(cursor);
    cursor = store.parent[cursor]!;
  }
  nodes.reverse();
  return nodes;
}

function reconstructStep(options: SearchOptions, store: NodeStore, node: number): PlannedStep | null {
  const finish = store.finish[node];
  if (finish) return finish.step;
  const parent = store.parent[node]!;
  if (parent === NO_NODE) throw new Error("A route node has no incoming movement.");
  const state = store.state[parent]!;
  const key = store.key[node]!;
  const remaining = store.remaining[node]!;
  const movements = options.context.catalogue.generate(state, options.context, digContextAt(options, state));
  for (let index = 0; index < movements.length; index += 1) {
    if (movements.remainingScaffolds[index] !== remaining) continue;
    if (packKey(movements.toX[index]!, movements.toY[index]!, movements.toZ[index]!) !== key) continue;
    if (!movements.settle(index)) continue;
    return movements.movement(index).step;
  }
  return null;
}

function buildPlan(
  options: SearchOptions,
  store: NodeStore,
  node: number,
  visited: number,
  complete: boolean,
): RoutePlan | null {
  const route = routeNodes(store, node);
  const steps: PlannedStep[] = [];
  let endpoint = route.length > 0 ? store.parent[route[0]!]! : node;
  for (const item of route) {
    const step = reconstructStep(options, store, item);
    if (step === null) break;
    steps.push(step);
    endpoint = item;
  }
  if (route.length > 0 && steps.length === 0) return null;
  const dependencies = new Set<number>();
  for (const step of steps) {
    for (const condition of step.preconditions) {
      const { x, y, z } = condition.position;
      if (options.context.world.blockAt(x, y, z).kind === "loaded") {
        dependencies.add(blockKey(condition.position));
      }
    }
  }
  const endState = store.state[endpoint]!;
  return Object.freeze({
    id: `${options.id}:route:${visited}`,
    goalRevision: options.goal.revision,
    start: options.start.node.feet,
    end: endState.node.feet,
    endNode: endState.node,
    steps: Object.freeze(steps),
    dependencies,
    totalCost: steps.reduce((total, step) => total + step.cost.total, 0),
    complete: complete && steps.length === route.length,
  });
}

type SegmentAttempt =
  | { readonly kind: "segment"; readonly plan: RoutePlan }
  | { readonly kind: "stale" }
  | { readonly kind: "none" };

function attemptSegment(
  options: SearchOptions,
  store: NodeStore,
  selection: ProgressSelection,
  visited: number,
): SegmentAttempt {
  if (store.parent[selection.node] === NO_NODE) return { kind: "none" };
  if (selection.selectedBy === "closest" && !selection.travelled) return { kind: "none" };
  const plan = buildPlan(options, store, selection.node, visited, false);
  return plan ? { kind: "segment", plan } : { kind: "stale" };
}

export class IncrementalSearch {
  readonly #options: SearchOptions;
  readonly #now: () => number;
  readonly #goal: SearchOptions["goal"];
  readonly #store = new NodeStore();
  readonly #open = new OpenSet(this.#store);
  readonly #arrivals = new ArrivalFrontier(this.#store);
  readonly #root: number;
  readonly #candidates: PartialRouteCandidates;
  #closest: number;
  #bestGoal = NO_NODE;
  #visited = 0;
  #generated = 1;
  #slices = 0;
  #computeMs = 0;
  #outsideRadius: number | null = null;
  #cancelled = false;
  #unavailablePartialRouteReported = false;
  #slice: { began: number; checkpoint: PartialRouteCheckpoint | undefined } = { began: 0, checkpoint: undefined };

  constructor(options: SearchOptions) {
    this.#options = options;
    this.#now = options.now ?? performance.now.bind(performance);
    this.#goal = options.goal;
    const heuristic = this.#goal.heuristic(options.start.node);
    this.#root = this.#store.add(
      blockKey(options.start.node.feet),
      options.start,
      0,
      heuristic,
      heuristic,
      0,
      NO_NODE,
      null,
    );
    this.#open.push(this.#root);
    this.#arrivals.keep(this.#root);
    this.#closest = this.#root;
    this.#candidates = new PartialRouteCandidates(this.#store, this.#root);
  }

  cancel(): void {
    this.#cancelled = true;
  }

  advance(budget: PlanningBudget = {}): SearchUpdate {
    this.#slices += 1;
    this.#slice = { began: this.#now(), checkpoint: undefined };
    const maxMs = budget.maximumMilliseconds ?? 8;
    const maxExpansions = budget.maximumExpansions ?? Number.POSITIVE_INFINITY;
    const store = this.#store;
    let expanded = 0;
    while (this.#open.size && expanded < maxExpansions && this.#now() - this.#slice.began < maxMs) {
      if (this.#cancelled) return { kind: "cancelled", evidence: this.#evidence() };
      const current = this.#open.pop();
      if (store.finish[current] === null && !this.#arrivals.isLive(current)) continue;
      this.#visited += 1;
      expanded += 1;
      this.#noteClosest(current);
      if (
        store.finish[current] ||
        this.#goal.isSatisfied(
          store.state[current]!.node,
          store.state[current]!.overlay.view(this.#options.context.world),
        )
      ) {
        return this.#finish(() => {
          const plan = buildPlan(this.#options, store, current, this.#visited, true);
          if (plan === null) return { kind: "stale", evidence: this.#evidence() };
          return {
            kind: plan.complete ? "complete" : "segment_ready",
            plan,
            evidence: this.#evidence(),
            checkpoint: this.#slice.checkpoint,
          };
        });
      }
      const limit = this.#limitReached();
      if (limit) return limit;
      this.#expand(current);
    }
    return this.#finish(() =>
      this.#open.size
        ? { kind: "progress", evidence: this.#evidence(), checkpoint: this.#slice.checkpoint }
        : this.#exhausted(),
    );
  }

  #finish(build: () => SearchUpdate): SearchUpdate {
    this.#computeMs += this.#now() - this.#slice.began;
    return build();
  }

  #exhausted(): SearchUpdate {
    const maximumRadius = this.#options.limits?.maximumRadius;
    if (maximumRadius !== undefined && this.#outsideRadius !== null) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = attemptSegment(this.#options, this.#store, selection, this.#visited);
      if (attempt.kind === "stale") return { kind: "stale", evidence: this.#evidence() };
      if (attempt.kind === "segment")
        return {
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint: this.#slice.checkpoint,
        };
      return {
        kind: "limit",
        limit: {
          kind: "radius",
          limit: maximumRadius,
          observed: this.#outsideRadius,
          closest: this.#closestEvidence(),
        },
        evidence: this.#evidence(),
      };
    }
    return {
      kind: "no_path",
      closest: this.#closestEvidence(),
      evidence: this.#evidence(),
      checkpoint: this.#slice.checkpoint,
    };
  }

  #limitReached(): SearchUpdate | undefined {
    const limits = this.#options.limits;
    if (!limits) return undefined;
    const spent = this.#computeMs + (this.#now() - this.#slice.began);
    const primary = limits.primaryTimeoutMs;
    if (this.#candidates.hasTravelled && primary !== undefined && spent >= primary) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = attemptSegment(this.#options, this.#store, selection, this.#visited);
      if (attempt.kind === "segment") {
        return this.#finish(() => ({
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint: this.#partialRouteCheckpoint(primary, selection, "segment_ready"),
        }));
      }
      if (attempt.kind === "stale") return this.#finish(() => ({ kind: "stale", evidence: this.#evidence() }));
      if (!this.#unavailablePartialRouteReported) {
        this.#unavailablePartialRouteReported = true;
        this.#slice.checkpoint = this.#partialRouteCheckpoint(primary, selection, "no_progress_candidate");
      }
    }
    const failure = limits.failureTimeoutMs;
    if (failure !== undefined && spent >= failure) {
      const selection = this.#candidates.select(this.#bestGoal, this.#closest);
      const attempt = attemptSegment(this.#options, this.#store, selection, this.#visited);
      if (attempt.kind === "stale") return this.#finish(() => ({ kind: "stale", evidence: this.#evidence() }));
      const checkpoint = this.#partialRouteCheckpoint(
        failure,
        selection,
        attempt.kind === "segment" ? "segment_ready" : "no_progress_candidate",
      );
      if (attempt.kind === "segment") {
        return this.#finish(() => ({
          kind: "segment_ready",
          plan: attempt.plan,
          evidence: this.#evidence(),
          checkpoint,
        }));
      }
      return this.#finish(() => ({
        kind: "limit",
        limit: { kind: "search_time", limit: failure, observed: Math.round(spent), closest: this.#closestEvidence() },
        evidence: this.#evidence(),
        checkpoint,
      }));
    }
    return undefined;
  }

  #noteClosest(current: number): void {
    const store = this.#store;
    const closest = this.#closest;
    const heuristic = store.heuristic[current]!;
    const closestHeuristic = store.heuristic[closest]!;
    if (
      heuristic < closestHeuristic ||
      (heuristic === closestHeuristic && store.cost[current]! < store.cost[closest]!)
    ) {
      this.#closest = current;
    }
  }

  #withinRadius(x: number, y: number, z: number): boolean {
    const maximum = this.#options.limits?.maximumRadius;
    if (maximum === undefined) return true;
    const start = this.#options.start.node.feet;
    const radius = Math.max(Math.abs(x - start.x), Math.abs(y - start.y), Math.abs(z - start.z));
    if (radius <= maximum) return true;
    this.#outsideRadius = Math.max(this.#outsideRadius ?? 0, radius);
    return false;
  }

  #expand(current: number): void {
    const { context } = this.#options;
    const store = this.#store;
    const state = store.state[current]!;
    const depth = store.depth[current]! + 1;
    const digContext = digContextAt(this.#options, state);
    const finish = this.#goal.finish?.(state, context, digContext);
    if (finish && this.#withinRadius(finish.to.x, finish.to.y, finish.to.z)) {
      const cost = store.cost[current]! + finish.cost;
      const terminal = store.add(
        blockKey(finish.to),
        finish.state,
        cost,
        this.#goal.heuristic(finish.state.node),
        cost,
        depth,
        current,
        finish,
      );
      if (this.#bestGoal === NO_NODE || cost < store.cost[this.#bestGoal]!) this.#bestGoal = terminal;
      this.#open.push(terminal);
      this.#generated += 1;
    }
    const movements = context.catalogue.generate(state, context, digContext);
    for (let index = 0; index < movements.length; index += 1) {
      const x = movements.toX[index]!;
      const y = movements.toY[index]!;
      const z = movements.toZ[index]!;
      if (!this.#withinRadius(x, y, z)) continue;
      const key = packKey(x, y, z);
      const cost = store.cost[current]! + movements.cost[index]!;
      if (this.#arrivals.dominated(key, movements.remainingScaffolds[index]!, cost)) continue;
      if (!movements.settle(index)) continue;
      this.#generated += 1;
      const arrival = movements.movement(index).state;
      const heuristic = this.#goal.heuristic(arrival.node);
      const node = store.add(key, arrival, cost, heuristic, cost + heuristic, depth, current, null);
      this.#arrivals.keep(node);
      if (
        this.#goal.isSatisfied(arrival.node, arrival.overlay.view(this.#options.context.world)) &&
        (this.#bestGoal === NO_NODE || cost < store.cost[this.#bestGoal]!)
      ) {
        this.#bestGoal = node;
      }
      this.#candidates.consider(node);
      this.#open.push(node);
    }
  }

  #evidence(): SearchEvidence {
    return { queued: this.#open.size, visited: this.#visited, generated: this.#generated, slices: this.#slices, computeMs: this.#computeMs };
  }

  #nodeEvidence(node: number) {
    const store = this.#store;
    return {
      position: store.feet(node),
      heuristic: store.heuristic[node]!,
      routeCost: store.cost[node]!,
      depth: store.depth[node]!,
    };
  }

  #partialRouteCheckpoint(
    threshold: number,
    selection: ProgressSelection,
    outcome: PartialRouteCheckpoint["outcome"],
  ): PartialRouteCheckpoint {
    const nearest = this.#candidates.nearest;
    const permissive = this.#candidates.mostPermissive;
    return {
      threshold,
      outcome,
      selectedBy: selection.selectedBy,
      openNodes: this.#open.size,
      start: this.#nodeEvidence(this.#root),
      closest: this.#nodeEvidence(this.#closest),
      selected: this.#nodeEvidence(selection.node),
      ...(nearest !== NO_NODE && { closestGenerated: this.#nodeEvidence(nearest) }),
      ...(permissive && {
        mostPermissiveProgress: {
          coefficient: permissive.coefficient,
          score: permissive.score,
          requiredBelow: this.#store.estimate[this.#root]!,
          node: this.#nodeEvidence(permissive.node),
        },
      }),
    };
  }

  #closestEvidence(): ClosestNodeEvidence {
    return {
      position: this.#store.feet(this.#closest),
      heuristic: this.#store.heuristic[this.#closest]!,
      routeCost: this.#store.cost[this.#closest]!,
      basis: "best_heuristic_search_node",
    };
  }
}
