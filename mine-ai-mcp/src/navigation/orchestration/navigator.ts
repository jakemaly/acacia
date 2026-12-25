import type { NavigationBot } from "../execution/bot.js";
import { ExpectedMutationLedger } from "../execution/mutations.js";
import type { Goal } from "../goals/goal.js";
import type { MovementPolicy } from "../movements/policy.js";
import type { StepFieldProvider } from "../step-field.js";
import { silentTelemetry, type TelemetrySink } from "../telemetry/index.js";
import type { WorldView } from "../world/world.js";
import { NavigationRun, type RunContext } from "./navigation-run.js";
import type { NavigationOutcome } from "../outcome.js";
import type {
  NavigationArrival,
  NavigationArrivalResult,
  NavigationCalculationFailureEvent,
  NavigationCalculationFailureResult,
} from "./process-events.js";
import { createMovementCatalogue, type MovementCatalogue } from "../movements/catalogue.js";
import type { SearchLimits } from "../search/search-result.js";

export interface NavigationRequest {
  readonly goal: Goal;
  readonly policy: MovementPolicy;
  readonly onArrival?: (arrival: NavigationArrival) => NavigationArrivalResult | Promise<NavigationArrivalResult>;
  readonly onCalculationFailure?: (
    event: NavigationCalculationFailureEvent,
  ) => NavigationCalculationFailureResult | Promise<NavigationCalculationFailureResult>;
  readonly signal?: AbortSignal;
  readonly searchLimits?: SearchLimits;
  readonly continuationSearchLimits?: SearchLimits;
  readonly stepField?: null | undefined;
}

export interface NavigationHandle {
  readonly runId: string;
  readonly outcome: Promise<NavigationOutcome>;
  cancel(reason?: string): void;
}

export type NavigationAdmission =
  | { readonly kind: "started"; readonly handle: NavigationHandle }
  | { readonly kind: "busy"; readonly activeRunId: string };

export interface Navigator {
  startRun(request: NavigationRequest): NavigationAdmission;
  setStepFieldProvider(provider: StepFieldProvider): void;
  readonly running: boolean;
  cancelActive(reason?: string): void;
  terminateActive(reason: string): void;
}

export function createNavigator(dependencies: {
  readonly world: WorldView;
  readonly bot: NavigationBot;
  readonly catalogue?: MovementCatalogue;
  readonly telemetry?: TelemetrySink;
  readonly createId?: () => string;
  readonly now?: () => number;
}): Navigator {
  let activeRun: NavigationRun | undefined;
  let activeControl: AbortController | undefined;
  let sequence = 0;
  const ledger = new ExpectedMutationLedger();
  const catalogue = dependencies.catalogue ?? createMovementCatalogue();
  const telemetry = dependencies.telemetry ?? silentTelemetry;
  const createId = dependencies.createId ?? (() => `navigation-${Date.now()}-${++sequence}`);
  let stepFieldProvider: StepFieldProvider | null = null;
  return {
    get running() {
      return activeRun !== undefined;
    },
    setStepFieldProvider(provider) {
      stepFieldProvider = provider;
    },
    startRun(request: NavigationRequest): NavigationAdmission {
      if (activeRun) return { kind: "busy", activeRunId: activeRun.context.runId };
      const runId = createId();
      const control = new AbortController();
      const context: RunContext = {
        runId,
        world: dependencies.world,
        bot: dependencies.bot,
        catalogue,
        ledger,
        telemetry,
        signal: request.signal ? AbortSignal.any([request.signal, control.signal]) : control.signal,
        stepField: request.stepField === null ? null : stepFieldProvider,
        ...(dependencies.now && { now: dependencies.now }),
      };
      const run = new NavigationRun({
        context,
        request,
        release: () => {
          if (activeRun === run) {
            activeRun = undefined;
            activeControl = undefined;
          }
        },
      });
      activeRun = run;
      activeControl = control;
      const outcome = run.execute();
      return { kind: "started", handle: { runId, outcome, cancel: (reason = "cancelled") => control.abort(reason) } };
    },
    cancelActive(reason = "cancelled") {
      activeControl?.abort(reason);
    },
    terminateActive(reason) {
      activeControl?.abort(reason);
      activeRun?.terminate();
    },
  };
}
