import { synchronousDiagnostic } from "../../execution/synchronous-diagnostic.js";
import type { NavigationCalculationFailure, NavigationEvidence, NavigationFailure, NavigationOutcome, NavigationSettlement, SearchReason } from "../outcome.js";
import { executeWorldEffect } from "../execution/world-effect.js";
import { OpenedPassages } from "../execution/opened-passages.js";
import { RouteExecutor, type RouteContext, type StepDecision } from "../execution/route-executor.js";
import type { ResolvedGoal } from "../goals/goal.js";
import { priceExcavation } from "../movements/excavation.js";
import {
  airMatcher,
  type PlannedStep,
  type PredictedWorldEffect,
  type RoutePlan,
  stateMatcher,
} from "../movements/movement.js";
import type { MovementPolicy, ScaffoldSelection } from "../movements/policy.js";
import { EMPTY_OVERLAY_IDENTITY, OverlayInterner, PlanningOverlay } from "../movements/planning-overlay.js";
import { IncrementalSearch } from "../search/search.js";
import type { StepField, StepFieldProvider } from "../step-field.js";
import { forRun, type RunTelemetry, type TelemetrySink } from "../telemetry/index.js";
import { navigationFeet } from "../world/block-geometry.js";
import { overheadPinningCell } from "../world/overhead-pin.js";
import { isSurfaceBobbing } from "./surface-bobbing.js";
import { PlanningStall } from "./planning-stall.js";
import {
  blockKey,
  blockLabel,
  blockPosition,
  samePosition,
  type BlockPosition,
  type NavigationObservation,
  type WorldChange,
} from "../world/world.js";
import type { NavigationRequest } from "./navigator.js";
import type { PlanningNode, MovementCatalogue } from "../movements/catalogue.js";
import type { MovementFailure } from "../execution/movement-failure.js";

type ActiveGoal = Extract<ResolvedGoal, { kind: "active" }>;
type PlanningResult =
  | {
      readonly kind: "plan";
      readonly plannedGoal: ActiveGoal;
      readonly latestGoal: ActiveGoal;
      readonly plan: RoutePlan;
    }
  | { readonly kind: "retry"; readonly reason: SearchReason }
  | { readonly kind: "outcome"; readonly outcome: NavigationSettlement };
interface PlanAhead {
  readonly effects: readonly PredictedWorldEffect[];
}
const STALLED_ROUTES = 3;
interface PendingContinuation {
  readonly from: PlanningNode;
  readonly scaffold: ScaffoldSelection | null;
  readonly result: Promise<PlanningResult>;
  readonly abandon: () => void;
}
type ExecutionResult = Exclude<PlanningResult, { readonly kind: "plan" }>;
type SearchAnswer =
  | { readonly kind: "plan"; readonly plan: RoutePlan; readonly latestGoal: ActiveGoal }
  | {
      readonly kind: "calculation_failed";
      readonly failure: NavigationCalculationFailure;
      readonly observation: NavigationObservation;
    }
  | { readonly kind: "stale" }
  | { readonly kind: "start_changed" }
  | { readonly kind: "arrived"; readonly node: PlanningNode; readonly observation: NavigationObservation }
  | { readonly kind: "goal_invalid"; readonly failure: NavigationFailure }
  | { readonly kind: "planning_stalled"; readonly failure: NavigationFailure }
  | { readonly kind: "stopped" };

function describeAbort(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) {
    if (reason.name === "TimeoutError") return "navigation timeout";
    if (reason.name === "AbortError") return "cancelled";
    return reason.message;
  }
  return "cancelled";
}

const PIN_RELEASE_DEADLINE_MS = 15_000;
const PIN_RELEASE_TICKS = 40;
const PIN_RELEASE_LIMIT = 3;

function describeError(cause: unknown): string {
  if (cause instanceof SuppressedError) {
    return `${describeError(cause.suppressed)}; cleanup failed: ${describeError(cause.error)}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

export interface RunContext extends RouteContext {
  readonly catalogue: MovementCatalogue;
  readonly telemetry: TelemetrySink;
  readonly stepField: StepFieldProvider | null;
  readonly now?: () => number;
}

export interface NavigationRunDependencies {
  readonly context: RunContext;
  readonly request: NavigationRequest;
  readonly release: () => void;
}

export class NavigationRun {
  readonly context: RunContext;
  readonly request: NavigationRequest;
  readonly release: () => void;
  readonly #events: RunTelemetry;
  readonly #passages: OpenedPassages;
  #searches = 0;
  #subscribed = false;
  readonly #searchIdentities = new Set<string>();
  readonly #planningStall = new PlanningStall();
  readonly #movementFailures = new Set<string>();
  #pinReleases = 0;
  #lastMovementFailure: MovementFailure | null = null;
  #progress: { readonly revision: string; readonly best: number; stalls: number } | null = null;
  #executed = false;
  readonly #visitedFeet = new Set<number>();
  #routeDependencies: ReadonlySet<number> = new Set<number>();
  #remainingSteps: readonly PlannedStep[] = [];
  #routeExecutor: RouteExecutor | undefined;
  #pending: PendingContinuation | null = null;
  #goalRevision = "unresolved";
  #policy: MovementPolicy;
  constructor(dependencies: NavigationRunDependencies) {
    this.context = dependencies.context;
    this.request = dependencies.request;
    this.#policy = Object.freeze({ ...dependencies.request.policy });
    this.release = dependencies.release;
    this.#events = forRun(this.context.telemetry, this.context.runId);
    const start = this.context.bot.observe();
    this.#passages = new OpenedPassages(this.context.world, start.dimension);
    this.#visitedFeet.add(blockKey(navigationFeet(start.position, start.stance === "supported")));
  }
  async execute(): Promise<NavigationOutcome> {
    const settled = await this.#navigateWithResources().catch((cause) => this.#internalError(cause));
    this.#events.emit({ kind: "cleanup_completed" });
    const pending = this.#passages.pending(this.context.bot.observe());
    const result =
      settled.kind === "completed" && pending.length > 0
        ? this.#failed({ kind: "restoration_incomplete", observation: "Arrived with an unrestored doorway." })
        : settled;
    const outcome: NavigationOutcome = {
      ...result,
      evidence: { unrestoredPassages: pending, cleanup: this.#cleanupEvidence() },
    };
    this.#events.emit({ kind: "run_settled", outcome: outcome.kind });
    return outcome;
  }
  #onWorldChange(change: WorldChange): void {
    let classification = this.context.ledger.classify(change, this.#routeDependencies, Date.now());
    if (
      classification === "irrelevant" &&
      change.after.kind === "loaded" &&
      change.after.traits.liquid === "lava" &&
      this.#lavaRefusesRoute(change.position)
    )
      classification = "invalidating";
    this.#events.emit({ kind: "world_change", classification, change });
    if (classification === "invalidating") this.#routeExecutor?.invalidate();
  }
  #internalError(cause: unknown): NavigationSettlement {
    if (this.context.signal.aborted) return this.#stopped();
    this.#events.error(cause);
    return this.#failed({ kind: "internal_error", message: describeError(cause) });
  }
  terminate(): void {
    this.#routeExecutor?.invalidate();
  }

  async #navigateWithResources(): Promise<NavigationSettlement> {
    await using resources = new AsyncDisposableStack();
    resources.defer(this.release);
    resources.defer(async () => {
      if (this.#pending) {
        this.#pending.abandon();
        await this.#pending.result.catch(() => undefined);
        this.#pending = null;
      }
    });
    this.#events.emit({ kind: "run_started" });
    const unsubscribe = this.context.world.subscribe((change) => this.#onWorldChange(change));
    this.#subscribed = true;
    resources.defer(() => {
      unsubscribe();
      this.#subscribed = false;
    });
    resources.defer(() => this.context.bot.clearOwnedControls());
    return await this.#navigate();
  }
  #cleanupEvidence(): NavigationEvidence["cleanup"] {
    return {
      listeners: this.#subscribed ? 1 : 0,
      controls: this.context.bot.ownedControlCount,
      expectations: this.context.ledger.activeCount,
    };
  }
  #observedNode(
    observation: NavigationObservation,
    feet = navigationFeet(observation.position, observation.stance === "supported"),
  ): PlanningNode {
    const scaffold = this.#policy.scaffold;
    return {
      feet,
      remainingScaffolds: scaffold ? (observation.inventory.get(scaffold.itemType) ?? 0) : 0,
      overlayId: EMPTY_OVERLAY_IDENTITY,
    };
  }
  #resolveGoal(
    observation: NavigationObservation,
    feet?: BlockPosition,
  ):
    | { readonly kind: "invalid"; readonly failure: NavigationFailure }
    | { readonly kind: "active"; readonly goal: ActiveGoal; readonly node: PlanningNode } {
    const goal = this.request.goal.resolve(observation);
    if (goal.kind === "invalid") {
      return { kind: "invalid", failure: { kind: "invalid_goal", observation: goal.observation } };
    }
    this.#goalRevision = goal.revision;
    return { kind: "active", goal, node: this.#observedNode(observation, feet) };
  }
  async #planFromHere(
    goal: ActiveGoal,
    node: PlanningNode,
    observation: NavigationObservation,
    reason: SearchReason,
  ): Promise<PlanningResult> {
    const pending = this.#pending;
    if (pending) {
      const endedWhereAssumed =
        samePosition(pending.from.feet, node.feet) &&
        node.remainingScaffolds >= pending.from.remainingScaffolds &&
        pending.scaffold?.itemType === this.#policy.scaffold?.itemType;
      if (!endedWhereAssumed) {
        this.#events.emit({
          kind: "continuation_abandoned",
          assumed: pending.from.feet,
          actual: node.feet,
          observation:
            `assumed ${pending.from.remainingScaffolds} of scaffold ${pending.scaffold?.itemType ?? "none"}, ` +
            `found ${node.remainingScaffolds} of ${this.#policy.scaffold?.itemType ?? "none"}`,
        });
        pending.abandon();
      }
      const planned = await pending.result;
      this.#pending = null;
      if (endedWhereAssumed) {
        const current = this.context.bot.observe();
        const actual = this.#observedNode(current);
        if (
          planned.kind === "plan" &&
          (current.stance === "airborne" ||
            !samePosition(pending.from.feet, actual.feet) ||
            actual.remainingScaffolds < pending.from.remainingScaffolds ||
            pending.scaffold?.itemType !== this.#policy.scaffold?.itemType)
        )
          return { kind: "retry", reason: "start_changed" };
        return planned;
      }
    }
    return this.#plan(goal, node, observation, reason);
  }
  #startContinuation(goal: ActiveGoal, plan: RoutePlan, observation: NavigationObservation): PendingContinuation {
    const control = new AbortController();
    const result = this.#plan(
      goal,
      plan.endNode,
      observation,
      "segment_continuation",
      AbortSignal.any([this.context.signal, control.signal]),
      { effects: plan.steps.flatMap((step) => step.effects) },
    );
    result.catch(() => undefined);
    return {
      from: plan.endNode,
      scaffold: this.#policy.scaffold,
      result,
      abandon: () => control.abort("continuation abandoned"),
    };
  }
  async #navigate(): Promise<NavigationSettlement> {
    let searchReason: SearchReason = "initial";
    for (;;) {
      if (this.context.signal.aborted) return this.#stopped();
      const observation = this.context.bot.observe();
      this.#policy = Object.freeze({ ...this.request.policy });
      const resolved = this.#resolveGoal(observation);
      if (resolved.kind === "invalid") return this.#failed(resolved.failure);
      const { goal, node } = resolved;
      if (goal.isSatisfied(node, this.context.world)) {
        const arrival = await this.#resolveArrival(node, observation);
        if (arrival.kind === "outcome") return arrival.outcome;
        searchReason = arrival.reason;
        continue;
      }
      const planningStall = this.#planningStall.check(observation);
      if (planningStall) return this.#failed(planningStall);
      if (observation.stance === "airborne") {
        const stable = await this.context.bot.stabilize(this.context.signal);
        if (stable.kind === "failed")
          return this.#failed({
            kind: "movement_failed",
            movement: { kind: "unstable", stepId: "stabilize", phase: "moving", observation: stable.observation },
          });
        continue;
      }
      const stalled = this.#judgeProgress(goal, node);
      if (stalled) return stalled;
      const planning = await this.#planFromHere(goal, node, observation, searchReason);
      if (planning.kind === "outcome") return planning.outcome;
      if (planning.kind === "retry") {
        searchReason = planning.reason;
        continue;
      }
      this.#pending = planning.plan.complete
        ? null
        : this.#startContinuation(planning.latestGoal, planning.plan, observation);
      const execution = await this.#executePlan(planning.plannedGoal, planning.plan);
      if (execution.kind === "outcome") return execution.outcome;
      searchReason = execution.reason;
    }
  }
  #judgeProgress(goal: ActiveGoal, node: PlanningNode): NavigationSettlement | null {
    const executed = this.#executed;
    this.#executed = false;
    const estimate = goal.heuristic(node);
    if (this.#progress === null || this.#progress.revision !== goal.revision || estimate < this.#progress.best) {
      this.#progress = { revision: goal.revision, best: estimate, stalls: 0 };
      return null;
    }
    if (!executed) return null;
    this.#progress.stalls += 1;
    if (this.#progress.stalls < STALLED_ROUTES) return null;
    return this.#failed({
      kind: "no_progress",
      reason: "repeated_execution_checkpoint",
      observation:
        `${STALLED_ROUTES} executed routes in a row began no nearer the goal than ${this.#progress.best.toFixed(1)} ` +
        `ticks away; the last from ${node.feet.x},${node.feet.y},${node.feet.z}`,
    });
  }
  async #plan(
    goal: ActiveGoal,
    node: PlanningNode,
    observation: NavigationObservation,
    reason: SearchReason,
    signal: AbortSignal = this.context.signal,
    ahead: PlanAhead | null = null,
  ): Promise<PlanningResult> {
    const field = this.context.stepField?.() ?? null;
    const identity =
      `${goal.revision}|${blockKey(node.feet)}|${observation.worldRevision}|${observation.resourceRevision}` +
      `|movement-failures:${this.#movementFailures.size}|field:${field?.fingerprint ?? "none"}`;
    if (this.#searchIdentities.has(identity))
      return {
        kind: "outcome",
        outcome: this.#failed({ kind: "no_progress", reason: "repeated_search", observation: identity }),
      };
    this.#searchIdentities.add(identity);
    const release = () => this.#searchIdentities.delete(identity);

    const answer = await this.#searchWithBodyOwnership(goal, node, reason, signal, field, ahead);
    switch (answer.kind) {
      case "stopped":
        release();
        return { kind: "outcome", outcome: this.#stopped() };
      case "goal_invalid":
      case "planning_stalled":
        return { kind: "outcome", outcome: this.#failed(answer.failure) };
      case "arrived":
        if (ahead) {
          release();
          return { kind: "retry", reason: "goal_revised" };
        }
        return this.#resolveArrival(answer.node, answer.observation);
      case "start_changed":
        release();
        return { kind: "retry", reason: "start_changed" };
      case "stale":
        release();
        return { kind: "retry", reason: "world_changed" };
      case "calculation_failed":
        if (ahead) {
          release();
          return { kind: "retry", reason: "calculation_failure" };
        }
        return this.#resolveCalculationFailure(answer.failure, answer.observation);
      case "plan":
        if (ahead) release();
        if (this.#goalRevisesRoute(goal, answer.latestGoal, answer.plan, node)) {
          release();
          return { kind: "retry", reason: "goal_revised" };
        }
        return { kind: "plan", plannedGoal: goal, latestGoal: answer.latestGoal, plan: answer.plan };
    }
  }
  async #searchWithBodyOwnership(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
    signal: AbortSignal,
    field: StepField | null,
    ahead: PlanAhead | null,
  ): Promise<SearchAnswer> {
    if (ahead) return this.#search(goal, node, reason, signal, field, ahead);
    const release = this.context.bot.holdPosition(this.context.world);
    try {
      return await this.#search(goal, node, reason, signal, field, null);
    } finally {
      try {
        if (this.context.bot.observe().stance === "airborne")
          await this.context.bot.stabilize(new AbortController().signal);
      } finally {
        release();
      }
    }
  }
  async #search(
    goal: ActiveGoal,
    node: PlanningNode,
    reason: SearchReason,
    signal: AbortSignal,
    field: StepField | null,
    ahead: PlanAhead | null,
  ): Promise<SearchAnswer> {
    const searchId = `${this.context.runId}:search:${++this.#searches}`;
    const searchStart = this.context.bot.observe();
    if (!ahead) this.#planningStall.begin(searchStart);
    this.#events.emit({ kind: "search_started", searchId, reason, goal: goal.revision });
    let overlay = new PlanningOverlay(new OverlayInterner());
    for (const effect of ahead?.effects ?? []) overlay = overlay.apply(effect);
    const search = new IncrementalSearch({
      id: searchId,
      start: { node: { ...node, overlayId: overlay.identity }, overlay },
      goal,
      context: {
        world: this.context.world,
        catalogue: this.context.catalogue,
        policy: this.#policy,
        player: this.context.bot.observe().player,
        protectedFeet: this.#visitedFeet,
        stepField: field,
      },
      limits: ahead ? (this.request.continuationSearchLimits ?? this.request.searchLimits) : this.request.searchLimits,
      ...(this.context.now && { now: this.context.now }),
    });
    for (;;) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal.aborted) {
        search.cancel();
        return { kind: "stopped" };
      }
      const stall = ahead ? null : this.#planningStall.check(this.context.bot.observe());
      if (stall) {
        search.cancel();
        return { kind: "planning_stalled", failure: stall };
      }
      const update = synchronousDiagnostic("navigation", `search_slice:${searchId}`, () => search.advance());
      if (update.kind !== "progress")
        this.#events.emit({
          kind: "search_finished",
          searchId,
          goal: goal.revision,
          result: update.kind,
          counts: update.evidence,
          exhausted:
            update.kind === "no_path"
              ? "frontier"
              : update.kind === "limit"
                ? update.limit.kind === "radius"
                  ? "radius"
                  : "compute_time"
                : null,
          limit: update.kind === "limit" ? update.limit : null,
          interpretation:
            update.kind === "no_path"
              ? "The explored frontier is exhausted under these observations and movement permissions; this is not proof that all terrain is unreachable."
              : update.kind === "limit"
                ? "The declared search resource was exhausted; geometry outside that search remains untested."
                : "This is the search result, before physical execution and arrival validation.",
        });
      this.#events.emit({
        kind: "search_slice",
        searchId,
        visited: update.evidence.visited,
        generated: update.evidence.generated,
        computeMs: update.evidence.computeMs,
        ...("checkpoint" in update && update.checkpoint && { checkpoint: update.checkpoint }),
      });
      if (update.kind === "cancelled") return { kind: "stopped" };
      const observation = this.context.bot.observe();
      if (
        !ahead &&
        (observation.stance === "airborne" ||
          !samePosition(node.feet, navigationFeet(observation.position, observation.stance === "supported"))) &&
        !isSurfaceBobbing(searchStart, observation, this.context.world)
      ) {
        search.cancel();
        return { kind: "start_changed" };
      }
      const resolved = this.#resolveGoal(observation);
      if (resolved.kind === "invalid") {
        search.cancel();
        return { kind: "goal_invalid", failure: resolved.failure };
      }
      if (resolved.goal.isSatisfied(resolved.node, this.context.world)) {
        search.cancel();
        return { kind: "arrived", node: resolved.node, observation };
      }
      if (update.kind === "progress") continue;
      if (update.kind === "stale") return { kind: "stale" };
      if (update.kind === "no_path" || update.kind === "limit") {
        const after = this.#lastMovementFailure ? { after: this.#lastMovementFailure } : {};
        return {
          kind: "calculation_failed",
          observation,
          failure:
            update.kind === "no_path"
              ? { kind: "no_path", search: update.evidence, closest: update.closest, ...after }
              : { kind: "search_limit", search: update.evidence, limit: update.limit, ...after },
        };
      }
      return { kind: "plan", plan: update.plan, latestGoal: resolved.goal };
    }
  }
  async #executePlan(goal: ActiveGoal, plan: RoutePlan): Promise<ExecutionResult> {
    this.#planningStall.committed();
    this.#lastMovementFailure = null;
    this.#executed = true;
    this.#routeDependencies = plan.dependencies;
    this.#remainingSteps = plan.steps;
    this.#events.emit({
      kind: "route_committed",
      planId: plan.id,
      steps: plan.steps.length,
      plan: { start: plan.start, end: plan.end, steps: plan.steps, complete: plan.complete },
    });
    const executor = new RouteExecutor({
      context: this.context,
      passages: this.#passages,
      plan,
      stepStarted: (step) =>
        this.#events.emit({ kind: "step_started", planId: plan.id, stepId: step.id, movement: step.kind }),
      phase: (step, phase) => this.#events.emit({ kind: "step_phase", stepId: step.id, phase }),
      stepCompleted: (step, arrival) => this.#onStepCompleted(goal, plan, step, arrival),
    });
    this.#routeExecutor = executor;
    const result = await executor.execute().finally(() => {
      if (this.#routeExecutor === executor) this.#routeExecutor = undefined;
    });
    switch (result.kind) {
      case "cancelled":
        return { kind: "outcome", outcome: this.#stopped() };
      case "invalidated":
        return { kind: "retry", reason: "world_changed" };
      case "goal_revised":
        return { kind: "retry", reason: "goal_revised" };
      case "goal_satisfied": {
        const observation = this.context.bot.observe();
        return this.#resolveArrival(this.#observedNode(observation, result.arrival), observation);
      }
      case "failed": {
        this.#lastMovementFailure = result.failure;
        this.#events.emit({
          kind: "step_failed",
          stepId: result.step.id,
          movement: result.step.kind,
          observation: result.failure.observation,
        });
        const held = await this.#releaseOverheadPin(plan);
        if (held) return held;
        return this.#movementFailureRepeated(goal, result.step)
          ? {
              kind: "outcome",
              outcome: this.#failed({
                kind: "no_progress",
                reason: "repeated_movement_failure",
                observation: result.failure.observation,
                movement: result.failure,
              }),
            }
          : { kind: "retry", reason: "movement_failed" };
      }
      case "exhausted":
        return { kind: "retry", reason: result.reason };
    }
  }
  #onStepCompleted(goal: ActiveGoal, plan: RoutePlan, step: PlannedStep, arrival: BlockPosition): StepDecision {
    this.#events.emit({ kind: "step_completed", stepId: step.id, movement: step.kind });
    const completed = plan.steps.indexOf(step);
    if (completed >= 0) this.#remainingSteps = plan.steps.slice(completed + 1);
    this.#visitedFeet.add(blockKey(arrival));
    const revised = this.#resolveGoal(this.context.bot.observe(), arrival);
    if (revised.kind === "invalid") return "goal_revised";
    if (revised.goal.isSatisfied(revised.node, this.context.world)) return "goal_satisfied";
    if (this.#goalRevisesRoute(goal, revised.goal, plan, revised.node)) return "goal_revised";
    return "continue";
  }
  #goalRevisesRoute(planned: ActiveGoal, latest: ActiveGoal, plan: RoutePlan, from: PlanningNode): boolean {
    if (planned.isSatisfied(plan.endNode, this.context.world))
      return !latest.isSatisfied(plan.endNode, this.context.world);
    return planned.revision !== latest.revision && latest.heuristic(plan.endNode) > latest.heuristic(from);
  }
  #movementFailureRepeated(goal: ActiveGoal, step: PlannedStep): boolean {
    const failureCell = blockKey(blockPosition(this.context.bot.observe().position));
    const identity = `${goal.revision}|${step.kind}|${blockKey(step.from)}>${blockKey(step.to)}|${failureCell}`;
    if (this.#movementFailures.has(identity)) return true;
    this.#movementFailures.add(identity);
    return false;
  }
  async #releaseOverheadPin(plan: RoutePlan): Promise<ExecutionResult | null> {
    const { bot, world, signal } = this.context;
    const cell = overheadPinningCell(world, bot.observe().position);
    if (cell === null) return null;
    const block = world.blockAt(cell.x, cell.y, cell.z);
    const label = blockLabel(cell);
    const held = (why: string): ExecutionResult => {
      const observation = `The body is held under ${label}, ${why}.`;
      this.#events.emit({ kind: "pinned_body", cell, released: false, observation });
      return { kind: "outcome", outcome: this.#failed({ kind: "no_progress", reason: "pinned_body", observation }) };
    };
    if (block.kind !== "loaded") return held("which is not loaded");
    if (!this.#policy.allowDigging) return held("which this route may not dig");
    if (!block.traits.safeToBreak) return held("which is not safe to break");
    if (this.#pinReleases >= PIN_RELEASE_LIMIT) return held("which has come back each time it was broken");
    const observation = bot.observe();
    const excavation = priceExcavation({
      world, policy: this.#policy, position: cell,
      digContext: {
        submergedAtEyes: observation.stance === "swimming",
        onGround: observation.stance === "supported",
        aquaAffinity: observation.player.aquaAffinity,
        effects: observation.player.effects,
      },
    });
    if (excavation.kind === "unavailable") return held(excavation.reason);
    if (excavation.digs.length !== 1) return held("which supports a falling column");
    const dig = excavation.digs[0]!;
    this.#pinReleases += 1;
    const token = { runId: this.context.runId, planId: plan.id, stepId: "overhead_pin", attempt: this.#pinReleases };
    bot.clearOwnedControls();
    const { result } = await executeWorldEffect({
      ...this.context,
      token,
      operation: { kind: "break", position: cell, expectedStateId: dig.stateId, toolType: dig.toolType, brings: [] },
      targets: [{ position: cell, before: stateMatcher(dig.stateId), after: airMatcher }],
      deadlineMs: Date.now() + Math.max(PIN_RELEASE_DEADLINE_MS, dig.expectedTicks * 100),
    });
    if (signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    if (result.kind !== "confirmed")
      return held(result.kind === "effect_failed" ? result.observation : `whose break was ${result.kind}`);
    const released = await this.#awaitRelease();
    if (signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    if (!released) return held("which did not release the body");
    this.#events.emit({ kind: "pinned_body", cell, released: true, observation: `Broke ${label} to stand up.` });
    this.#movementFailures.clear();
    return { kind: "retry", reason: "movement_failed" };
  }
  #awaitRelease(): Promise<boolean> {
    const { bot, world, signal } = this.context;
    const clear = () => overheadPinningCell(world, bot.observe().position) === null;
    if (clear()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const resources = new DisposableStack();
      const finish = () => {
        resources.dispose();
        resolve(!signal.aborted && clear());
      };
      let ticks = 0;
      resources.defer(bot.subscribePhysicsTick(() => {
        if (clear() || ++ticks >= PIN_RELEASE_TICKS) finish();
      }));
      signal.addEventListener("abort", finish, { once: true });
      resources.defer(() => signal.removeEventListener("abort", finish));
      const timer = setTimeout(finish, PIN_RELEASE_TICKS * 50);
      resources.defer(() => clearTimeout(timer));
      if (signal.aborted) finish();
    });
  }

  async #resolveArrival(node: PlanningNode, observation: NavigationObservation): Promise<ExecutionResult> {
    const result = this.request.onArrival
      ? await this.request.onArrival({
          goalRevision: this.#goalRevision,
          node,
          observation,
          signal: this.context.signal,
        })
      : ({ kind: "completed" } as const);
    this.#events.emit({ kind: "goal_arrived", result: result.kind });
    if (result.kind === "continue" && !this.context.signal.aborted) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    return result.kind === "continue"
      ? { kind: "retry", reason: "arrival_continuation" }
      : { kind: "outcome", outcome: { kind: "completed" } };
  }
  async #resolveCalculationFailure(
    failure: NavigationCalculationFailure,
    observation: NavigationObservation,
  ): Promise<PlanningResult> {
    if (!this.request.onCalculationFailure) {
      return { kind: "outcome", outcome: this.#failed(failure) };
    }
    const result = await this.request.onCalculationFailure({
      failure,
      observation,
      signal: this.context.signal,
    });
    this.#events.emit({ kind: "calculation_failed", failure: failure.kind, result: result.kind });
    if (this.context.signal.aborted) return { kind: "outcome", outcome: this.#stopped() };
    return result.kind === "continue"
      ? { kind: "retry", reason: "calculation_failure" }
      : { kind: "outcome", outcome: { kind: "completed" } };
  }
  #stopped(): NavigationSettlement {
    return { kind: "stopped", reason: describeAbort(this.context.signal.reason) };
  }
  #failed(failure: NavigationFailure): NavigationSettlement {
    return { kind: "failed", failure };
  }
  #lavaRefusesRoute(at: BlockPosition): boolean {
    return this.#remainingSteps.some(
      ({ to }) =>
        Math.abs(at.x - to.x) + Math.abs(at.z - to.z) === 1 &&
        (at.y === to.y || at.y === to.y + 1) &&
        this.#policy.decideStep(to.x, to.y, to.z, this.context.world).kind === "prohibited",
    );
  }
}
