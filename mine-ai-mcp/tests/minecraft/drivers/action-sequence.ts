import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import { checkExpectation, expectationSchema, playerParams, ticksSchema } from "../driver-params.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";

const stepSchema = z.strictObject({
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()),
  expect: expectationSchema,
  idleWithinTicks: ticksSchema.optional(),
});

const responseSchema = z.enum(["fight", "evade", "hide"]);

const options = {
  waitTicks: ticksSchema.optional(),
  idleWithinTicks: ticksSchema.optional(),
  holdTicks: ticksSchema.optional(),
  forbidResponses: z.array(responseSchema).min(1).optional(),
};

const sequenceSchema = z.strictObject({ ...options, actions: z.array(stepSchema).min(1) });

const penSchema = z.strictObject({ ...options, actions: z.array(stepSchema).optional() }).refine(
  ({ waitTicks, actions }) => waitTicks !== undefined || (actions?.length ?? 0) > 0,
  "declare waitTicks, actions, or both",
);

const POLICY_ACTION = "set_survival_policy";

const recentEventsSchema = z.object({
  status: z.literal("succeeded"),
  events: z.array(z.object({ type: z.string(), payload: z.unknown() })),
  remainingEventCount: z.number().int().nonnegative(),
});

const reflexOutcomeSchema = z.object({
  source: z.literal("hostile_reflex"),
  evidence: z.object({ outcome: z.object({ response: z.string(), outcome: z.string() }) }),
});

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const schema = "players" in context.scenario.params ? penSchema : sequenceSchema;
  const { waitTicks, idleWithinTicks, actions = [], holdTicks, forbidResponses } = playerParams(context, schema);
  if (waitTicks !== undefined) await context.waitForTicks(waitTicks);
  const summaries: string[] = waitTicks === undefined ? [] : [`waited ${waitTicks} ticks`];
  let latest: ScenarioCall | undefined;
  if (idleWithinTicks !== undefined) {
    const idle = await waitForIdleBody(context, idleWithinTicks);
    if (!idle.idle) {
      return { status: "failed", detail: `The body was still owned (${idle.owner}) after ${idle.waited} ticks; no request was made.` };
    }
    latest = idle.latest;
    summaries.push(`waited ${idle.waited} ticks for an idle body`);
  }
  for (const [index, { action, input, expect, idleWithinTicks: stepIdle }] of actions.entries()) {
    if (stepIdle !== undefined) {
      const idle = await waitForIdleBody(context, stepIdle);
      if (!idle.idle) {
        summaries.push(`${index + 1}. the body was still owned (${idle.owner}) after ${idle.waited} ticks; no request was made`);
        return { status: "failed", detail: summaries.join("; ") };
      }
      latest = idle.latest;
      summaries.push(`waited ${idle.waited} ticks for an idle body`);
    }
    let request = input;
    if (action === POLICY_ACTION && !("expected_revision" in input)) {
      if (latest?.survivalPolicy?.revision === undefined) latest = await context.call("view_status", {});
      const current = latest.survivalPolicy?.revision;
      if (current === undefined) throw new Error("No action reply carried the survival policy revision.");
      request = { ...input, expected_revision: current };
    }
    const output = await context.call(action, request);
    latest = output;
    const { matches, detail } = checkExpectation(expect, output);
    summaries.push(`${index + 1}. ${detail}`);
    if (!matches) return { status: "failed", detail: summaries.join("; ") };
  }
  if (holdTicks !== undefined) {
    await context.waitForTicks(holdTicks);
    summaries.push(`held ${holdTicks} ticks`);
  }
  if (forbidResponses !== undefined) {
    const responses = await reflexResponses(context);
    const forbidden = responses.filter((entry) => forbidResponses.some((name) => entry.startsWith(`${name}:`)));
    summaries.push(`reflex responses: ${responses.join(", ") || "none"}`);
    if (forbidden.length > 0) {
      return { status: "failed", detail: `Forbidden reflex response recorded (${forbidden.join(", ")}); ${summaries.join("; ")}` };
    }
  }
  return { status: "succeeded", detail: summaries.join("; ") };
}

async function waitForIdleBody(context: ScenarioContext, withinTicks: number) {
  for (let waited = 0; ; waited += 5) {
    const latest = await context.call("view_status", {});
    const { owner } = viewStatusResultSchema.parse(latest.result).situation.activity;
    if (owner === "idle") return { idle: true as const, waited, latest };
    if (waited >= withinTicks) return { idle: false as const, waited, owner };
    await context.waitForTicks(5);
  }
}

async function reflexResponses(context: ScenarioContext): Promise<string[]> {
  const responses: string[] = [];
  for (;;) {
    const page = recentEventsSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
    for (const event of page.events) {
      if (event.type !== "survival_outcome") continue;
      const outcome = reflexOutcomeSchema.safeParse(event.payload);
      if (outcome.success) {
        const { response, outcome: result } = outcome.data.evidence.outcome;
        responses.push(`${response}:${result}`);
      }
    }
    if (page.remainingEventCount === 0) return responses;
  }
}
