import type { Goal } from "./goals/goal.js";
import type { MovementPolicy } from "./movements/policy.js";
import type { Navigator } from "./orchestration/navigator.js";
import type { NavigationFailure, NavigationOutcome } from "./outcome.js";
import type { BlockPosition } from "./world/world.js";
import {
  describeCalculationFailure,
  type NavigationArrival,
  type NavigationArrivalResult,
  type NavigationCalculationFailureEvent,
  type NavigationCalculationFailureResult,
} from "./orchestration/process-events.js";
import type { MovementFailure } from "./execution/movement-failure.js";
import type { SearchLimits } from "./search/search-result.js";

export const DEFAULT_SEARCH_LIMITS = Object.freeze({
  primaryTimeoutMs: 500,
  failureTimeoutMs: 2_000,
} satisfies SearchLimits);

export const DEFAULT_CONTINUATION_SEARCH_LIMITS = Object.freeze({
  primaryTimeoutMs: 4_000,
  failureTimeoutMs: 5_000,
} satisfies SearchLimits);

export type NavigationResult =
  | { readonly status: "completed"; readonly elapsedMs: number }
  | {
      readonly status: "stopped";
      readonly reason: string;
      readonly elapsedMs: number;
      readonly failureKind?: NavigationFailure["kind"];
      readonly failedBreak?: BlockPosition;
    };

export interface NavigateOptions {
  readonly movements: MovementPolicy;
  readonly goal: Goal;
  readonly onArrival?: (arrival: NavigationArrival) => NavigationArrivalResult | Promise<NavigationArrivalResult>;
  readonly onCalculationFailure?: (
    event: NavigationCalculationFailureEvent,
  ) => NavigationCalculationFailureResult | Promise<NavigationCalculationFailureResult>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  readonly onToolSelected?: (itemType: number | null) => void;
  readonly searchLimits?: SearchLimits;
  readonly allowBreathEscape?: boolean;
  readonly stepField?: null;
}

export type Navigate = (options: NavigateOptions) => Promise<NavigationResult>;

function outcomeReason(outcome: Exclude<NavigationOutcome, { kind: "completed" }>): string {
  if (outcome.kind === "stopped") return outcome.reason;
  const failure = outcome.failure;
  if (failure.kind === "internal_error") return failure.message;
  if (failure.kind === "invalid_goal" || failure.kind === "world_unavailable") return failure.observation;
  if (failure.kind === "no_path" || failure.kind === "search_limit") return describeCalculationFailure(failure);
  if (failure.kind === "no_progress") return `${failure.reason}: ${failure.observation}`;
  if (failure.kind === "resource_changed" || failure.kind === "restoration_incomplete") return failure.observation;
  return failure.movement.observation;
}

export function failedBreakOf(outcome: NavigationOutcome): BlockPosition | undefined {
  if (outcome.kind !== "failed") return undefined;
  const failure = outcome.failure;
  const movement: MovementFailure | undefined =
    failure.kind === "movement_failed" ? failure.movement
      : failure.kind === "no_progress" ? failure.movement
        : undefined;
  return movement?.operation?.kind === "break" ? movement.operation.position : undefined;
}

export async function runNavigation(navigator: Navigator, options: NavigateOptions): Promise<NavigationResult> {
  options.signal?.throwIfAborted();
  const startedAt = Date.now();
  const stops = [options.signal, options.stopSignal];
  if (options.timeoutMs !== undefined) stops.push(AbortSignal.timeout(options.timeoutMs));
  const signal = AbortSignal.any(stops.filter((source) => source !== undefined));
  const admission = navigator.startRun({
    goal: options.goal,
    policy: options.movements,
    ...(options.onArrival && { onArrival: options.onArrival }),
    ...(options.onCalculationFailure && { onCalculationFailure: options.onCalculationFailure }),
    stepField: options.stepField,
    signal,
    searchLimits: {
      ...DEFAULT_SEARCH_LIMITS,
      ...options.searchLimits,
    },
    continuationSearchLimits: {
      ...DEFAULT_CONTINUATION_SEARCH_LIMITS,
      ...options.searchLimits,
    },
  });
  if (admission.kind === "busy") throw new Error(`Navigation is busy with run ${admission.activeRunId}.`);

  const outcome = await admission.handle.outcome;
  const pending = outcome.evidence.unrestoredPassages
    .map(({ position, observation }) => `Doorway at ${position.x},${position.y},${position.z}: ${observation}`)
    .join(" ");
  if (options.signal?.aborted && pending) {
    throw new Error(`${outcome.kind === "completed" ? "Navigation cancelled." : outcomeReason(outcome)} ${pending}`);
  }
  options.signal?.throwIfAborted();
  const elapsedMs = Date.now() - startedAt;
  if (outcome.kind === "completed") return { status: "completed", elapsedMs };
  const failedBreak = failedBreakOf(outcome);
  return {
    status: "stopped",
    reason: [outcomeReason(outcome), pending].filter(Boolean).join(" "),
    elapsedMs,
    ...(outcome.kind === "failed" && { failureKind: outcome.failure.kind }),
    ...(failedBreak && { failedBreak }),
  };
}
