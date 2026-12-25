import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import type { ScenarioContext } from "../scenario.ts";

const cellSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const paramsSchema = z.strictObject({ cell: cellSchema, refuse: cellSchema });

export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { cell, refuse } = paramsSchema.parse(context.scenario.params);

  await context.waitForTicks(20);

  const wrong = await context.call("use_bucket", { action: "fill", liquid: "water", ...refuse });
  if (wrong.result.status !== "failed" || !wrong.result.error.startsWith("[BUCKET_NOT_A_SOURCE]") || wrong.durationMs > 1_500) {
    return { status: "failed", detail: `Stone cell was not refused before walking: ${wrong.summary}` };
  }

  const filled = await context.call("use_bucket", { action: "fill", liquid: "water", ...cell });
  return {
    status: filled.result.status === "succeeded" ? "succeeded" : "failed",
    detail: `Stone correctly refused before walking; ${filled.summary}`,
  };
}
