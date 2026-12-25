import { z } from "zod";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import type { ClientCompletion } from "mine-labs/client";
import { checkExpectation, expectationSchema, playerParams, ticksSchema } from "../driver-params.ts";
import type { ScenarioContext } from "../scenario.ts";

const observedLeg = {
  label: z.string().min(1),
  settleTicks: ticksSchema.default(10),
  expect: expectationSchema,
  takeover: z.string().min(1).optional(),
};

const navigateLegSchema = z.strictObject({
  ...observedLeg,
  target: z.union([z.tuple([z.number(), z.number(), z.number()]), z.tuple([z.number(), z.number()])]),
  range: z.number().nonnegative(),
  dig: z.boolean().optional(),
  scaffold: z.boolean().optional(),
  build: z.boolean().optional(),
  tolerance: z.number().nonnegative().default(0.75),
});

const actionLegSchema = z.strictObject({
  ...observedLeg,
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()),
});

const courseSchema = z.strictObject({
  dig: z.boolean().default(false),
  scaffold: z.boolean().default(false),
  waitTicks: ticksSchema.optional(),
  legs: z.array(z.union([navigateLegSchema, actionLegSchema])).min(1),
});

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const course = playerParams(context, courseSchema);
  if (course.waitTicks !== undefined) await context.waitForTicks(course.waitTicks);
  const completed: string[] = [];
  const fail = (detail: string): ClientCompletion => ({ status: "failed", detail: [...completed, detail].join("; ") });

  for (const leg of course.legs) {
    let marker: { x: number; y: number; z: number; reach: number } | undefined;
    let output;
    if ("action" in leg) {
      output = await context.call(leg.action, leg.input);
    } else {
      const [x, y, z] = leg.target.length === 3 ? leg.target : [leg.target[0], undefined, leg.target[1]];
      if (y !== undefined) marker = { x, y, z, reach: leg.range + leg.tolerance };
      output = await context.call("navigate", {
        x,
        ...(y === undefined ? {} : { y }),
        z,
        range: leg.range,
        dig: leg.dig ?? course.dig,
        scaffold: leg.scaffold ?? course.scaffold,
        ...(leg.build === undefined ? {} : { build: leg.build }),
      });
    }
    const expected = checkExpectation(leg.expect, output);
    const takenOver =
      leg.takeover !== undefined &&
      (("kind" in output.result && output.result.kind === "runtime_failure") || output.result.status === "failed" || output.result.status === "cancelled") &&
      output.summary.includes(leg.takeover);
    const detail = takenOver ? output.summary : expected.detail;
    if (!expected.matches && !takenOver) return fail(`${leg.label}: ${detail}`);

    await context.waitForTicks(leg.settleTicks);
    const status = await context.call("view_status", {});
    const observed = viewStatusResultSchema.parse(status.result);
    if (observed.status !== "succeeded") return fail(`${leg.label}: ${status.summary}`);
    const { position, vitals, lastDeath } = observed.situation;
    const where = `at ${position.x.toFixed(2)}, ${position.y.toFixed(2)}, ${position.z.toFixed(2)}`;
    if (lastDeath !== null) return fail(`${leg.label}: died (${lastDeath.cause ?? "unknown cause"}) after ${detail}`);
    if (vitals.health < 20) return fail(`${leg.label}: health ${vitals.health} ${where} after ${detail}`);
    if (output.result.status === "succeeded" && marker) {
      const distance = Math.hypot(position.x - (marker.x + 0.5), position.y - marker.y, position.z - (marker.z + 0.5));
      if (distance > marker.reach) {
        return fail(`${leg.label}: observed arrival ${distance.toFixed(2)} blocks from marker ${where} after ${detail}`);
      }
    }
    completed.push(`${leg.label}: ${detail}`);
  }
  return { status: "succeeded", detail: completed.join("; ") };
}
