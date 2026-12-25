import { randomUUID } from "node:crypto";
import { outranksReflex } from "../survival/control/priority.js";
import { BodyAbort, type BodyAbortCause, type Continuation } from "../session/abort.js";
import type { RequestEvidence, RequestSnapshot, RequestState } from "../session/request.js";
import { RequestProgress, reflexStateKey, type CombatResourceObservation, type ProgressPosition, type ReflexActivityObservation, type ReflexStateIdentity } from "../session/progress.js";
import type { ToolSnapshot } from "../world/tool-tiers.js";
import { runWithHighlighter, type BlockHighlighter } from "@aibengineering/minecraft-block-highlighter";
import type { RequestExecution, ActionExecution } from "../actions/action.js";
import {
  type Action,
  type ActionOutput,
  type ActionResult,
  type RuntimeFailure,
} from "../actions/index.js";
import type { ActionRunnerStatus, BodyClaim, BodyOwner, BodyOwnership, ClaimSettlement } from "../session/body-owner.js";

export interface ActionRunnerOptions {
  readonly highlighter?: BlockHighlighter;
  readonly position?: () => ProgressPosition | null;
  readonly tools?: () => ToolSnapshot;
}


const outcomes = {
  actionBusy: (activeAction: { action: string; startedAt: string }) =>
    `[ACTION_BUSY] ${activeAction.action} has been running since ${activeAction.startedAt}; no new action started.`,
  invalidArguments: (cause: unknown) => `[INVALID_ARGUMENTS] ${message(cause)}`,
  executionError: message,
} as const;

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export type ForegroundCancellation =
  | {
      readonly kind: "cancellation_requested";
      readonly action: string;
      readonly startedAt: string;
      readonly reason: string;
    }
  | { readonly kind: "idle"; readonly reason: string };

interface Preemption {
  readonly reason: string;
  readonly cause: BodyAbortCause;
  readonly verdict: Promise<Continuation>;
}

interface ActiveAction {
  readonly metadata: NonNullable<ActionRunnerStatus["activeAction"]>;
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  readonly handoff: Preemption | null;
  settle(): void;
  preemption: Preemption | null;
  predecessor: ActiveAction | null;
  released: boolean;
}

type PhysicalSessionState =
  | { readonly kind: "idle" }
  | { readonly kind: "foreground"; readonly action: ActiveAction }
  | {
      readonly kind: "yielding";
      readonly interrupted: ActiveAction;
      readonly takeover: ActiveAction;
      readonly cause: BodyAbortCause;
    }
  | { readonly kind: "takeover"; readonly action: ActiveAction };

interface AdmittedRequest {
  readonly id: string;
  readonly requestId: number | null;
  readonly action: string;
  readonly admittedAt: number;
  readonly lifetime: AbortController;
  objective: unknown;
  state: RequestState;
  evidence: (() => RequestEvidence) | null;
  readonly progress: RequestProgress;
}

function activeAction(action: string, handoff: Preemption | null = null): ActiveAction {
  const controller = new AbortController();
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    metadata: { action, startedAt: new Date().toISOString() },
    controller,
    settled,
    handoff,
    settle,
    preemption: null,
    predecessor: null,
    released: false,
  };
}

function refusal<Name extends string, Result extends ActionResult>(
  action: Name,
  error: string,
): ActionOutput<Name, Result> {
  const result: RuntimeFailure = { kind: "runtime_failure", status: "failed", error };
  return { action, durationMs: 0, result };
}

function measured<Name extends string, Result extends ActionResult>(
  action: Name,
  startedAtMs: number,
  result: Result | RuntimeFailure,
  interruptions: readonly string[] = [],
): ActionOutput<Name, Result> {
  const output: ActionOutput<Name, Result> = { action, durationMs: Date.now() - startedAtMs, result };
  return interruptions.length > 0 ? { ...output, interruptions: [...interruptions] } : output;
}

function returnedUnfinished<Result extends ActionResult>(
  result: Result | RuntimeFailure,
  reflexReason: string,
): Result | RuntimeFailure {
  if (result.status !== "cancelled") return result;
  const detail = result.error && !reflexReason.includes(result.error) ? `: ${result.error}` : ".";
  return { ...result, status: "failed", error: `${reflexReason}; the reflex returned the request unfinished${detail}` } as Result | RuntimeFailure;
}

export class ActionRunner implements BodyOwner {
  readonly #highlighter: BlockHighlighter | undefined;
  readonly #position: () => ProgressPosition | null;
  readonly #tools: () => ToolSnapshot;
  readonly #connection = new AbortController();
  #state: PhysicalSessionState = { kind: "idle" };
  #admittedRequest: AdmittedRequest | null = null;
  #precedingRequest: { requestId: number; completedAtMs: number } | null = null;
  readonly #ownershipListeners = new Set<() => void>();
  #beforeForegroundResume: (() => void) | null = null;
  #baseline: { readonly name: string; readonly release: () => void } | null = null;

  constructor(options: ActionRunnerOptions = {}) {
    this.#highlighter = options.highlighter;
    this.#position = options.position ?? (() => null);
    this.#tools = options.tools ?? (() => ({ tools: [], armour: [] }));
  }

  #currentAction(): ActiveAction | null {
    switch (this.#state.kind) {
      case "idle":
        return null;
      case "foreground":
      case "takeover":
        return this.#state.action;
      case "yielding":
        return this.#state.takeover;
    }
  }

  readonly run = async <Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>,
    input: unknown,
    signal?: AbortSignal,
    requestId?: number,
    actionId?: string,
  ): Promise<ActionOutput<Name, Result>> => {
    const startedAt = Date.now();
    const invocation: AdmittedRequest = {
      id: actionId ?? randomUUID(),
      requestId: requestId ?? null,
      action: definition.name,
      admittedAt: startedAt,
      lifetime: new AbortController(),
      objective: null,
      state: { kind: "admitted" },
      evidence: null,
      progress: new RequestProgress(this.#position(), this.#tools),
    };
    try {
      const output = await this.#whileConnected(() => this.#run(definition, input, invocation, signal));
      return invocation.state.kind === "admitted"
        ? output
        : this.#finishedOutput(output, invocation);
    } catch (cause) {
      const output = measured<Name, Result>(definition.name, startedAt, {
        kind: "runtime_failure",
        status: "failed",
        error: message(cause),
      });
      return invocation.state.kind === "admitted"
        ? output
        : this.#finishedOutput(output, invocation);
    } finally {
      invocation.state = { kind: "returned" };
      invocation.lifetime.abort("Admitted request settled.");
      if (this.#admittedRequest === invocation) {
        this.#admittedRequest = null;
        if (invocation.requestId !== null) {
          this.#precedingRequest = { requestId: invocation.requestId, completedAtMs: Date.now() };
        }
      }
    }
  };

  async #run<Name extends string, Request, Result extends ActionResult>(
    definition: Action<Name, Request, Result>,
    input: unknown,
    invocation: AdmittedRequest,
    signal?: AbortSignal,
  ): Promise<ActionOutput<Name, Result>> {
    if (this.#connection.signal.aborted) return refusal(definition.name, message(this.#connection.signal.reason));
    let request: Request;
    try {
      request = definition.parse(input);
    } catch (cause) {
      return refusal(definition.name, outcomes.invalidArguments(cause));
    }

    if (
      definition.execute &&
      (definition.execution.kind === "control" || definition.execution.kind === "information")
    ) {
      const execute = definition.execute;
      return measured(
        definition.name,
        Date.now(),
        await this.#execute(definition.execution, (context) => execute(request, context), signal),
      );
    }

    signal?.throwIfAborted();
    const active = this.#currentAction();
    if (active) return refusal(definition.name, outcomes.actionBusy(active.metadata));
    if (this.#admittedRequest) return refusal(definition.name, outcomes.actionBusy({
      action: this.#admittedRequest.action, startedAt: new Date(this.#admittedRequest.admittedAt).toISOString(),
    }));
    this.#releaseBaseline();
    invocation.objective = request;
    invocation.evidence = () => ({ baseline: null, checkpoint: { phase: "executing" },
      completion: { kind: "event", observed: false, owes: `The ${definition.name} executor must return its observed outcome.` } });
    const observeProgress = (read: () => RequestEvidence) => {
      invocation.evidence = () => {
        const evidence = read();
        return definition.checkpointSchema
          ? { ...evidence, checkpoint: definition.checkpointSchema.parse(evidence.checkpoint) } : evidence;
      };
    };
    this.#admittedRequest = invocation;
    for (const state of this.#reflexStates.values()) invocation.progress.reflexActivity({ kind: "active", state });
    const startedAtMs = Date.now();
    const resumable = definition.execution.kind === "resumable_task";
    let execute: RequestExecution<Result> | null = null;
    const interruptions: string[] = [];
    let running = activeAction(definition.name);
    this.#state = { kind: "foreground", action: running };
    invocation.state = { kind: "running" };
    this.#ownershipChanged();
    while (true) {
      const actionSignal = signal ? AbortSignal.any([signal, running.controller.signal]) : running.controller.signal;
      let result: Result | RuntimeFailure;
      try {
        result = await this.#execute(
          definition.execution,
          (context) => {
            if (execute === null) {
              if (definition.begin)
                execute = definition.begin(request, invocation.lifetime.signal, observeProgress);
              else {
                const run = definition.execute;
                execute = (attempt) => run(request, attempt);
              }
            }
            return execute({ ...context, observeProgress });
          },
          actionSignal,
        );
      } finally {
        if (this.#state.kind === "foreground" && this.#state.action === running) this.#state = { kind: "idle" };
        running.settle();
        running.released = true;
        this.#ownershipChanged();
      }
      let preemption = running.preemption;
      if (!preemption || this.#connection.signal.aborted) {
        return measured(definition.name, startedAtMs, result, interruptions);
      }
      do {
        const verdict = await preemption.verdict;
        if (signal?.aborted || invocation.lifetime.signal.aborted) {
          interruptions.push(preemption.reason);
          return measured(definition.name, startedAtMs, result, interruptions);
        }
        const returned = verdict.kind === "cancel"
          ? result
          : returnedUnfinished(result, [preemption.reason, verdict.kind === "return" ? verdict.reason : null].filter(Boolean).join(" "));
        if (!resumable) return measured(definition.name, startedAtMs, returned, interruptions);
        if (verdict.kind !== "resume") {
          if (verdict.kind === "return" && verdict.reason) interruptions.push(verdict.reason);
          return measured(definition.name, startedAtMs, returned, interruptions);
        }
        interruptions.push(preemption.reason);
        if (!this.#currentAction()) {
          invocation.state = { kind: "resuming" };
          invocation.progress.transition("resuming");
          this.#beforeForegroundResume?.();
        }
        preemption = this.#currentAction()?.handoff ?? null;
      } while (preemption);
      if (invocation.lifetime.signal.aborted) return measured(definition.name, startedAtMs, result, interruptions);
      this.#connection.signal.throwIfAborted();
      running = activeAction(definition.name);
      this.#state = { kind: "foreground", action: running };
      invocation.state = { kind: "running" };
      invocation.progress.transition("running");
      this.#ownershipChanged();
    }
  }

  readonly cancelActive = (
    reason: string,
    cause: BodyAbortCause = { kind: "cancelled", by: "model" },
  ): ForegroundCancellation => {
    const abort = new BodyAbort(cause, reason);
    this.#admittedRequest?.lifetime.abort(abort);
    const active = this.#currentAction();
    if (!active) return { kind: "idle", reason };
    const { action, startedAt } = active.metadata;
    active.controller.abort(abort);
    if (this.#state.kind === "yielding") {
      this.#state.interrupted.preemption = null;
      this.#state.interrupted.controller.abort(abort);
    }
    return { kind: "cancellation_requested", action, startedAt, reason };
  };

  cancelRequest(id: string, reason: string): ForegroundCancellation {
    const request = this.#admittedRequest;
    if (!request || request.id !== id) return { kind: "idle", reason };
    const abort = new BodyAbort({ kind: "cancelled", by: "model" }, reason);
    request.lifetime.abort(abort);
    request.progress.transition("stopping");
    if (this.#state.kind === "foreground") this.#state.action.controller.abort(abort);
    if (this.#state.kind === "yielding") this.#state.interrupted.controller.abort(abort);
    return { kind: "cancellation_requested", action: request.action, startedAt: new Date(request.admittedAt).toISOString(), reason };
  }

  samplePosition(discontinuity?: string): void {
    const owner = this.ownership().current;
    this.#admittedRequest?.progress.sample(this.#position(), owner !== null && owner !== this.#admittedRequest.action, discontinuity);
  }

  recordCombatResource(observation: CombatResourceObservation): void {
    this.#admittedRequest?.progress.combatResource(observation);
  }

  combatResourceScope(): string | null { return this.#admittedRequest?.id ?? null; }

  readonly #reflexStates = new Map<string, ReflexStateIdentity>();

  recordReflexActivity(observation: ReflexActivityObservation): void {
    const key = reflexStateKey(observation.state);
    if (observation.kind === "left") this.#reflexStates.delete(key);
    else this.#reflexStates.set(key, observation.state);
    this.#admittedRequest?.progress.reflexActivity(observation);
  }

  recordScopedCombatResource(scope: string, observation: CombatResourceObservation): void {
    if (this.#admittedRequest?.id === scope) this.#admittedRequest.progress.combatResource(observation);
  }

  progress() { return this.#admittedRequest?.progress.snapshot() ?? null; }

  #finishedOutput<Name extends string, Result extends ActionResult>(output: ActionOutput<Name, Result>, request: AdmittedRequest): ActionOutput<Name, Result> {
    const cancellation = request.lifetime.signal.reason;
    if (cancellation instanceof BodyAbort && cancellation.detail.kind === "cancelled" && "kind" in output.result && output.result.kind === "runtime_failure") {
      output = { ...output, result: { kind: "runtime_failure", status: "cancelled", error: cancellation.message } };
    }
    request.progress.sample(this.#position(), false);
    const progress = request.progress.finish();
    const snapshot = this.#requestSnapshot(request, { kind: "returned" });
    const evidence = snapshot.evidence;
    return { ...output, durationMs: progress.elapsedMs, progress, request: {
      ...snapshot,
      evidence: output.result.status === "succeeded" && evidence?.completion.kind === "event"
        ? { ...evidence, completion: { ...evidence.completion, observed: true } } : evidence,
    } };
  }

  disconnect(reason: string): void {
    this.#connection.abort(new BodyAbort({ kind: "connection_lost" }, `[MINECRAFT_DISCONNECTED] ${reason}`));
    this.cancelActive(reason, { kind: "connection_lost" });
    this.#releaseBaseline();
    this.#state = { kind: "idle" };
    this.#ownershipChanged();
  }

  dimensionChanged(from: string, to: string): void {
    this.#releaseBaseline();
    if (this.#state.kind !== "takeover" && this.#state.kind !== "yielding") return;
    const cause = new BodyAbort({ kind: "dimension_changed", from, to }, `Dimension changed from ${from} to ${to}.`);
    let owner = this.#currentAction();
    while (owner && !owner.released) {
      owner.controller.abort(cause);
      owner = owner.predecessor;
    }
    this.#ownershipChanged();
  }


  readonly claim = <Value>(
    name: string,
    reason: string,
    work: (signal: AbortSignal) => Promise<ClaimSettlement<Value>>,
    releaseAfterAdmission?: () => void,
  ): BodyClaim<Value> => {
    if (this.#connection.signal.aborted) return { kind: "closed", cause: { kind: "connection_lost" } };
    const interrupted = this.#currentAction();
    if (
      interrupted &&
      (this.#state.kind === "yielding" || this.#state.kind === "takeover") &&
      !outranksReflex(name, interrupted.metadata.action)
    )
      return { kind: "busy", activeAction: interrupted.metadata };
    const cause: BodyAbortCause = { kind: "preempted", by: name };
    let settleVerdict!: (verdict: Continuation) => void;
    const verdict = new Promise<Continuation>((resolve) => {
      settleVerdict = resolve;
    });
    const handoff = { reason, cause, verdict };
    const takeover = activeAction(name, handoff);
    takeover.predecessor = interrupted;
    const settleContinuation = (result: Continuation) => {
      if (takeover.preemption) void takeover.preemption.verdict.then(settleVerdict);
      else settleVerdict(result);
    };
    if (interrupted) {
      interrupted.preemption = handoff;
      this.#state = { kind: "yielding", interrupted, takeover, cause };
      interrupted.controller.abort(new BodyAbort(cause, reason));
    } else {
      this.#releaseBaseline();
      this.#state = { kind: "takeover", action: takeover };
    }
    if (this.#admittedRequest) {
      this.#admittedRequest.state = { kind: "suspended", by: name, cause };
      this.#admittedRequest.progress.transition("suspended");
    }
    this.#ownershipChanged();

    const outcome = (async () => {
      try {
        let releaseFailure: { cause: unknown } | null = null;
        try {
          if (interrupted) releaseAfterAdmission?.();
        } catch (cause) {
          releaseFailure = { cause };
        }
        const settlement = await this.#whileConnected(async () => {
          if (interrupted) await interrupted.settled;
          this.#connection.signal.throwIfAborted();
          if (this.#currentAction() === takeover) this.#state = { kind: "takeover", action: takeover };
          this.#ownershipChanged();
          if (releaseFailure) throw releaseFailure.cause;
          return work(AbortSignal.any([takeover.controller.signal, this.#connection.signal]));
        });
        const aborted = takeover.controller.signal.reason;
        settleContinuation(
          aborted instanceof BodyAbort && aborted.detail.kind === "dimension_changed"
            ? { kind: "resume" }
            : settlement.continuation,
        );
        return settlement.value;
      } catch (cause) {
        const aborted = takeover.controller.signal.reason;
        settleContinuation(
          aborted instanceof BodyAbort && aborted.detail.kind === "dimension_changed"
            ? { kind: "resume" }
            : { kind: "return", reason: null },
        );
        throw cause;
      } finally {
        if (this.#state.kind === "takeover" && this.#state.action === takeover) this.#state = { kind: "idle" };
        takeover.settle();
        takeover.released = true;
        this.#ownershipChanged();
      }
    })();

    return { kind: "claimed", interrupted: interrupted?.metadata ?? null, outcome };
  };

  requestContext() {
    return {
      requestId: this.#admittedRequest?.requestId ?? null,
      preceding: this.#admittedRequest ? null : this.#precedingRequest,
    };
  }

  request(): RequestSnapshot | null {
    const request = this.#admittedRequest;
    return request ? this.#requestSnapshot(request, request.state) : null;
  }

  #requestSnapshot(request: AdmittedRequest, state: RequestState): RequestSnapshot {
    const observed = (() => {
      try { return { evidence: request.evidence?.() ?? null }; }
      catch (error) {
        return { evidence: null, observationError: error instanceof Error ? error.message : String(error) };
      }
    })();
    return {
      id: request.id,
      requestId: request.requestId,
      action: request.action,
      admittedAt: request.admittedAt,
      state,
      objective: request.objective,
      ...observed,
    };
  }

  ownership(): BodyOwnership {
    const state = this.#state;
    let releasing = state.kind === "yielding" ? state.interrupted : null;
    while (releasing?.predecessor && !releasing.predecessor.released) releasing = releasing.predecessor;
    return {
      current:
        state.kind === "idle"
          ? (this.#baseline?.name ?? null)
          : state.kind === "yielding"
            ? releasing!.metadata.action
            : state.action.metadata.action,
      reserved: state.kind === "yielding" ? state.takeover.metadata.action : null,
      transfer:
        state.kind === "yielding"
          ? {
              from: releasing!.metadata.action,
              to: state.takeover.metadata.action,
              cause: state.cause,
            }
          : null,
      connected: !this.#connection.signal.aborted,
    };
  }

  onOwnershipChange(listener: () => void): () => void {
    this.#ownershipListeners.add(listener);
    return () => {
      this.#ownershipListeners.delete(listener);
    };
  }

  onBeforeForegroundResume(check: () => void): () => void {
    this.#beforeForegroundResume = check;
    return () => {
      if (this.#beforeForegroundResume === check) this.#beforeForegroundResume = null;
    };
  }

  holdBaseline(name: string, release: () => void): boolean {
    if (this.#state.kind !== "idle" || this.#connection.signal.aborted) return false;
    if (this.#baseline?.name === name) return true;
    this.#releaseBaseline();
    this.#baseline = { name, release };
    this.#ownershipChanged();
    return true;
  }

  releaseBaseline(name: string): void {
    if (this.#baseline?.name !== name) return;
    this.#releaseBaseline();
    this.#ownershipChanged();
  }

  #releaseBaseline(): void {
    const baseline = this.#baseline;
    this.#baseline = null;
    baseline?.release();
  }

  #ownershipChanged(): void {
    for (const listener of this.#ownershipListeners) listener();
  }

  status(): ActionRunnerStatus {
    return {
      busy: this.#state.kind !== "idle" || this.#admittedRequest !== null,
      activeAction: this.#currentAction()?.metadata ?? null,
      owner: this.#state.kind,
    };
  }

  async #execute<Result extends ActionResult>(
    execution: ActionExecution,
    run: RequestExecution<Result>,
    signal?: AbortSignal,
  ): Promise<Result | RuntimeFailure> {
    const context = { signal: signal ? AbortSignal.any([signal, this.#connection.signal]) : this.#connection.signal };
    try {
      context.signal?.throwIfAborted();
      const execute = async () => {
        if (execution.kind === "task" || execution.kind === "resumable_task") await execution.prepare?.();
        context.signal.throwIfAborted();
        return runWithHighlighter(this.#highlighter?.scope(context.signal) ?? { enabled: false, signal: context.signal }, () =>
          run(context),
        );
      };
      return await execute();
    } catch (cause) {
      return {
        kind: "runtime_failure",
        status: this.#connection.signal.aborted ? "failed" : context.signal.aborted ? "cancelled" : "failed",
        error: outcomes.executionError(this.#connection.signal.aborted ? this.#connection.signal.reason : cause),
      };
    }
  }

  async #whileConnected<Value>(work: () => Promise<Value>): Promise<Value> {
    this.#connection.signal.throwIfAborted();
    let rejectDisconnected!: (reason: unknown) => void;
    const disconnected = new Promise<never>((_resolve, reject) => {
      rejectDisconnected = reject;
    });
    const onDisconnect = () => rejectDisconnected(this.#connection.signal.reason);
    this.#connection.signal.addEventListener("abort", onDisconnect, { once: true });
    try {
      return await Promise.race([work(), disconnected]);
    } finally {
      this.#connection.signal.removeEventListener("abort", onDisconnect);
    }
  }
}
