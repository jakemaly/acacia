import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ObserveRequest, RequestSnapshot } from "../session/request.js";
import { progressSchema, type Progress } from "../session/progress.js";
import { requestSchema, survivalStatusSchema, type SurvivalStatus } from "../survival/evidence/contract.js";
import { policySnapshotSchema, type PolicySnapshot } from "../survival/policy/contract.js";
import type { Facts } from "../utils/facts.js";

export type ActionResult =
  { status: "succeeded" } | { status: "partial" | "failed" | "cancelled"; error: string };

export function actionResultSchema<const Evidence extends z.ZodRawShape>(evidence: Evidence) {
  return z.discriminatedUnion("status", [
    z.strictObject({ ...evidence, status: z.literal("succeeded") }),
    z.strictObject({ ...evidence, status: z.literal("partial"), error: z.string() }),
    z.strictObject({ ...evidence, status: z.literal("failed"), error: z.string() }),
    z.strictObject({ ...evidence, status: z.literal("cancelled"), error: z.string() }),
  ]);
}

export const runtimeFailureSchema = z.discriminatedUnion("status", [
  z.strictObject({ kind: z.literal("runtime_failure"), status: z.literal("failed"), error: z.string() }),
  z.strictObject({ kind: z.literal("runtime_failure"), status: z.literal("cancelled"), error: z.string() }),
]);

export type RuntimeFailure = z.output<typeof runtimeFailureSchema>;

export type ActionOutput<Name extends string, Result extends ActionResult> = {
  action: Name;
  durationMs: number;
  result: Result | RuntimeFailure;
  interruptions?: readonly string[];
  survivalPolicy?: PolicySnapshot;
  survival?: SurvivalStatus;
  request?: RequestSnapshot;
  progress?: Progress;
};

export function actionOutputSchema<const Name extends string, Result extends ActionResult>(
  name: Name,
  resultSchema: z.ZodType<Result, Result>,
  progressRequestSchema: z.ZodType<RequestSnapshot, RequestSnapshot> = requestSchema,
): z.ZodType<ActionOutput<Name, Result>, ActionOutput<Name, Result>> {
  return z.strictObject({
    action: z.literal(name),
    durationMs: z.number().int().nonnegative(),
    result: z.union([resultSchema, runtimeFailureSchema]),
    interruptions: z.array(z.string().min(1)).min(1).optional(),
    survivalPolicy: policySnapshotSchema.optional(),
    survival: survivalStatusSchema.optional(),
    request: progressRequestSchema.optional(),
    progress: progressSchema.optional(),
  });
}

export interface ActionContext {
  readonly signal?: AbortSignal;
  readonly observeProgress?: ObserveRequest;
}

export type ActionExecution =
  | { readonly kind: "information" }
  | {
      readonly kind: "task";
      readonly prepare?: () => Promise<void> | void;
    }
  | { readonly kind: "resumable_task"; readonly prepare?: () => Promise<void> | void }
  | { readonly kind: "control" };

interface ActionContract<
  Name extends string = string,
  Request = unknown,
  Result extends ActionResult = ActionResult,
> {
  name: Name;
  description: string;
  inputSchema: z.ZodObject;
  resultSchema: z.ZodType<Result, Result>;
  checkpointSchema?: z.ZodType<Facts, Facts>;
  progressRequestSchema: z.ZodType<RequestSnapshot, RequestSnapshot>;
  outputSchema: z.ZodType<ActionOutput<Name, Result>, ActionOutput<Name, Result>>;
  formatResult(result: Result): string;
  annotations?: ToolAnnotations;
  parse(input: unknown): Request;
}

export type RequestExecution<Result extends ActionResult> = (context: ActionContext) => Promise<Result>;

export type OneShotAction<
  Name extends string = string,
  Request = unknown,
  Result extends ActionResult = ActionResult,
> = ActionContract<Name, Request, Result> & {
  execution: Exclude<ActionExecution, { kind: "resumable_task" }>;
  execute(request: Request, context: ActionContext): Promise<Result>;
  begin?: never;
};

export type ResumableAction<
  Name extends string = string,
  Request = unknown,
  Result extends ActionResult = ActionResult,
> = ActionContract<Name, Request, Result> & {
  execution: Extract<ActionExecution, { kind: "resumable_task" }>;
  begin(request: Request, lifetime: AbortSignal, observe: ObserveRequest): RequestExecution<Result>;
  execute?: never;
};

export type Action<
  Name extends string = string,
  Request = unknown,
  Result extends ActionResult = ActionResult,
> = OneShotAction<Name, Request, Result> | ResumableAction<Name, Request, Result>;

type Definition<Action> = Omit<Action, "outputSchema" | "progressRequestSchema" | "annotations"> & {
  readonly annotations?: Omit<ToolAnnotations, "readOnlyHint">;
};

export type ActionDefinition<Name extends string, Request, Result extends ActionResult> =
  Definition<OneShotAction<Name, Request, Result>> | Definition<ResumableAction<Name, Request, Result>>;

export function defineAction<const Name extends string, Request, Result extends ActionResult>(
  definition: Definition<OneShotAction<Name, Request, Result>>,
): OneShotAction<Name, Request, Result>;
export function defineAction<const Name extends string, Request, Result extends ActionResult>(
  definition: Definition<ResumableAction<Name, Request, Result>>,
): ResumableAction<Name, Request, Result>;
export function defineAction<const Name extends string, Request, Result extends ActionResult>(
  definition: ActionDefinition<Name, Request, Result>,
): Action<Name, Request, Result>;
export function defineAction<const Name extends string, Request, Result extends ActionResult>(
  definition: ActionDefinition<Name, Request, Result>,
): Action<Name, Request, Result> {
  const progressRequestSchema = definition.checkpointSchema ? requestSchema.extend({
    action: z.literal(definition.name),
    evidence: requestSchema.shape.evidence.unwrap().extend({
      checkpoint: z.union([z.strictObject({ phase: z.literal("executing") }), definition.checkpointSchema]),
    }).nullable(),
  }) : requestSchema;
  const outputSchema = actionOutputSchema(definition.name, definition.resultSchema, progressRequestSchema);
  return {
    ...definition,
    annotations: {
      ...definition.annotations,
      readOnlyHint: definition.execution.kind === "information",
    },
    outputSchema,
    progressRequestSchema,
  };
}
