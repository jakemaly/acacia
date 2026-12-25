import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import { checkExpectation, expectationSchema, playerParams, ticksSchema } from "../driver-params.ts";
import type { ScenarioContext } from "../scenario.ts";

const stepSchema = z.strictObject({
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()),
  expect: expectationSchema,
});

const requestSchema = z.strictObject({
  idleWithinTicks: ticksSchema,
  actions: z.array(stepSchema).min(1),
  rate: z.strictObject({
    step: z.number().int().nonnegative(),
    count: z.number().int().positive(),
    minimumPerMinute: z.number().positive(),
  }).optional(),
  holdTicks: ticksSchema.optional(),
});

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { idleWithinTicks, actions, rate, holdTicks } = playerParams(context, requestSchema);
  if (rate && rate.step >= actions.length) throw new Error(`rate.step ${rate.step} names no step.`);
  let waited = 0;
  for (;;) {
    const { situation } = viewStatusResultSchema.parse((await context.call("view_status", {})).result);
    if (situation.activity.owner === "idle") break;
    if (waited >= idleWithinTicks) {
      return { status: "failed", detail: `The body was still owned (${situation.activity.owner}) after ${waited} ticks; nothing was requested.` };
    }
    await context.waitForTicks(5);
    waited += 5;
  }
  const summaries = [`waited ${waited} ticks for an idle body`];
  for (const [index, { action, input, expect }] of actions.entries()) {
    const output = await context.call(action, input);
    const { matches, detail } = checkExpectation(expect, output);
    summaries.push(`${index + 1}. ${detail}`);
    if (!matches) return { status: "failed", detail: summaries.join("; ") };
    if (rate?.step === index) {
      const minutes = output.durationMs / 60_000;
      const perMinute = rate.count / minutes;
      summaries.push(`${rate.count} in ${minutes.toFixed(1)} min: ${perMinute.toFixed(2)} per minute (minimum ${rate.minimumPerMinute})`);
      if (perMinute < rate.minimumPerMinute) return { status: "failed", detail: summaries.join("; ") };
    }
  }
  if (holdTicks !== undefined) {
    await context.waitForTicks(holdTicks);
    summaries.push(`held ${holdTicks} ticks`);
  }
  return { status: "succeeded", detail: summaries.join("; ") };
}
