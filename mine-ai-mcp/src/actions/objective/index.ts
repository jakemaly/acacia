import type { Bot } from "mineflayer";
import type { NavigationRuntime } from "../../navigation/index.js";
import type { RequestEvidence } from "../../session/request.js";
import { observeFortressReturn } from "../../survival/state/fortress-return.js";
import type { Facts } from "../../utils/facts.js";
import { defineAction, type Action, type ActionContext, type ActionResult, type RequestExecution } from "../action.js";
import { equipInputSchema } from "../equip/contract.js";
import { objectiveCheckpointSchema, objectiveResultSchema, RUN_OBJECTIVE, RUN_OBJECTIVE_DESCRIPTION, runObjectiveInputSchema,
  type Objective, type ObjectiveResult, type StepEvidence } from "./contract.js";
import { childActions, objectiveRoute, observeBroadGround, type Step, stockedRoute } from "./routes.js";
import { createDragonBedSkill } from "./dragon-bed.js";
import { createStrongholdStairSkill } from "./stronghold-stairs.js";
import { createWaitForFountainSkill } from "./wait-for-fountain.js";

export { RUN_OBJECTIVE, RUN_OBJECTIVE_DESCRIPTION, runObjectiveInputSchema } from "./contract.js";

interface Child {
  step: Step;
  stop: AbortController;
  deadline?: AbortSignal;
  prepare?: () => Promise<void> | void;
  run: RequestExecution<ActionResult>;
  resumable: boolean;
  interrupted: boolean;
  read?: () => RequestEvidence;
}

const permitted = new Set<string>(childActions);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function childCheckpoint(child?: Child): Facts {
  try { return child?.read?.()?.checkpoint ?? null; }
  catch { return null; }
}

function canRepeat(step: Step): boolean {
  return step.action === "build_structure" || (step.action === "equip" &&
    equipInputSchema.parse(step.args).items.every(item => item.source_slot === undefined));
}

function startChild(bot: Bot, step: Step, definitions: ReadonlyMap<string, Action>, lifetime: AbortSignal): Child {
  const action = definitions.get(step.action);
  if (!action || !permitted.has(step.action) || action.execution.kind === "information" || action.execution.kind === "control")
    throw new Error(`The ${step.action} Minecraft skill is unavailable.`);
  const request = action.parse(step.args);
  const stop = new AbortController();
  const signal = AbortSignal.any([lifetime, stop.signal]);
  const deadline = step.maximumMs === undefined ? undefined : AbortSignal.timeout(step.maximumMs);
  let read: (() => RequestEvidence) | undefined;
  const observe = (watch: () => RequestEvidence) => { read = watch; };
  const execute = action.begin
    ? action.begin(request, signal, observe)
    : (context: ActionContext) => action.execute(request, { ...context, observeProgress: observe });
  if (step.returnPortal) observeFortressReturn(bot, step.returnPortal, signal);
  return { step, stop, deadline, prepare: action.execution.prepare, interrupted: false, resumable: Boolean(action.begin) || canRepeat(step),
    run: context => execute({ ...context, observeProgress: observe }), get read() { return read; } };
}

export function createRunObjectiveAction(bot: Bot, definitions: () => readonly Action[], navigation?: NavigationRuntime) {
  const privateSkills = [createDragonBedSkill(bot), createWaitForFountainSkill(bot),
    ...(navigation ? [createStrongholdStairSkill(bot, navigation)] : [])];
  return defineAction({
    name: RUN_OBJECTIVE,
    description: RUN_OBJECTIVE_DESCRIPTION,
    inputSchema: runObjectiveInputSchema,
    resultSchema: objectiveResultSchema,
    checkpointSchema: objectiveCheckpointSchema,
    annotations: { destructiveHint: true, openWorldHint: true, idempotentHint: false },
    execution: { kind: "resumable_task" },
    parse: input => runObjectiveInputSchema.parse(input).objective,
    formatResult: result => formatObjectiveResult(result),
    begin: (objective: Objective, lifetime, observe) => {
      const registry = new Map([...definitions(), ...privateSkills].map(action => [action.name, action]));
      const steps: StepEvidence[] = [];
      const route = stockedRoute(bot, objectiveRoute(bot, objective), observeBroadGround(bot, lifetime));
      const position = () => {
        const foot = bot.entity?.position;
        return foot ? { dimension: bot.game.dimension, x: foot.x, y: foot.y, z: foot.z } : null;
      };
      const baseline = position();
      let active: Child | undefined;
      let phase: ObjectivePhase = "working";
      let cursor = route.next();
      let completed = 0;
      let verified: ObjectiveResult["objective"]["verified"] = null;
      observe(() => ({
        baseline: { kind: objective.kind, start: baseline },
        checkpoint: { phase, kind: objective.kind, step: steps.length + Number(Boolean(active)), completed,
          childAction: active?.step.action ?? null, label: active?.step.label ?? null,
          childCheckpoint: childCheckpoint(active), steps: steps.slice() },
        completion: { kind: "event", observed: phase === "completed", owes: "Complete the objective from observed Minecraft outcomes." },
      }));
      lifetime.addEventListener("abort", () => active?.stop.abort(lifetime.reason), { once: true });

      function settle(status: ObjectiveResult["status"], reason: string | null, finalized = true): ObjectiveResult {
        if (finalized) phase = status === "succeeded" ? "completed" : status === "cancelled" ? "cancelled" : "blocked";
        const evidence = { kind: objective.kind, steps: steps.slice(), position: position(), blocked: reason, verified };
        return status === "succeeded" ? { status, objective: evidence }
          : { status, error: reason ?? "Objective unfinished.", objective: evidence };
      }

      function record(step: Step, status: StepEvidence["status"], reason: string | null): void {
        steps.push({ step: steps.length + 1, name: step.label, action: step.action, status, reason, evidence: childCheckpoint(active) });
        if (status === "succeeded") ++completed;
      }
      const incomplete = () => steps.some(step => step.status === "succeeded" || step.status === "partial") ? "partial" : "failed";
      const interrupted = (signal: AbortSignal) => settle("cancelled", message(signal.reason ?? lifetime.reason), lifetime.aborted);

      return async ({ signal = lifetime }) => {
        while (!cursor.done) {
          phase = "working";
          if (signal.aborted || lifetime.aborted) return interrupted(signal);
          const step = cursor.value;
          let result: ActionResult;
          try {
            active ??= startChild(bot, step, registry, lifetime);
            if (active.interrupted && !active.resumable) {
              const reason = `${step.label} was interrupted with unknown changes. Inspect the observed inventory or world before planning the remaining work.`;
              record(step, "unknown", reason);
              active.stop.abort();
              active = undefined;
              return settle(incomplete(), reason);
            }
            await active.prepare?.();
            signal.throwIfAborted();
            lifetime.throwIfAborted();
            active.interrupted = true;
            result = await active.run({ signal: active.deadline ? AbortSignal.any([signal, active.deadline]) : signal });
          } catch (cause) {
            result = { status: "failed", error: message(cause) };
          }
          if (signal.aborted || lifetime.aborted) {
            if (result.status !== "succeeded") return interrupted(signal);
          }
          if (step.maximumMs !== undefined && active?.deadline?.aborted && result.status !== "succeeded") {
            const evidence = childCheckpoint(active);
            const gained = evidence && typeof evidence === "object" && "gained" in evidence ? evidence.gained : null;
            result = { status: typeof gained === "number" && gained > 0 ? "partial" : "failed",
              error: `${step.label} reached its ${step.maximumMs / 1_000}s limit. Continue from observed inventory and safe footing.` };
          }
          record(step, result.status, result.status === "succeeded" ? null : result.error);
          active?.stop.abort();
          active = undefined;
          cursor = route.next(result);
        }
        verified = cursor.value.verified;
        if (signal.aborted || lifetime.aborted) return interrupted(signal);
        return cursor.value.blocked
          ? settle(incomplete(), cursor.value.blocked)
          : settle("succeeded", null);
      };
    },
  });
}

type ObjectivePhase = "working" | "completed" | "blocked" | "cancelled";
function formatObjectiveResult(result: ObjectiveResult): string {
  const { kind, steps, position, blocked, verified } = result.objective;
  const passed = steps.filter(step => step.status === "succeeded").length;
  const recent = steps.slice(-6).map(step => `- ${step.name}: ${step.status}${step.reason ? ` — ${step.reason.slice(0, 350)}` : ""}`);
  return [`Objective: ${kind}. ${passed}/${steps.length} attempted steps completed.`,
    ...(position ? [`Last observed position: ${position.dimension} ${Math.floor(position.x)}, ${Math.floor(position.y)}, ${Math.floor(position.z)}.`] : []),
    ...recent,
    ...(blocked ? [`Blocker: ${blocked.slice(0, 500)}`] : []),
    ...(verified ? [`Observed outcome: ${JSON.stringify(verified)}.`] : []),
  ].join("\n");
}
