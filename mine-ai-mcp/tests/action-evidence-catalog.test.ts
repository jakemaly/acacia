import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { describeActionTools } from "../src/actions/describe.ts";
import { catalogueGaps, evidenceParamsSchema } from "../tools/action-evidence/capture.ts";

const tour = fileURLToPath(new URL("../tools/action-evidence/action-catalog.yaml", import.meta.url));

test("the evidence tour calls every published tool exactly once", async () => {
  const published = describeActionTools().filter((tool) => !tool.debugOnly).map((tool) => tool.name);
  const { steps } = evidenceParamsSchema.parse((await loadScenario(tour)).params);
  assert.deepEqual(catalogueGaps(published, steps), []);
});

test("an incomplete, repeated or unknown step is reported", () => {
  const steps = [{ action: "view_status" }, { action: "view_status" }, { action: "fly" }];
  assert.deepEqual(catalogueGaps(["view_status", "navigate", "wait_for_action"], steps), [
    "duplicate steps: view_status",
    "missing published tools: navigate",
    "unknown tools: fly",
  ]);
});
