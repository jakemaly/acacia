import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { rawActionInputSchema } from "../src/actions/raw-action/contract.js";
import { useContainerInputSchema } from "../src/actions/use-container/contract.js";
import { gameArguments, gameTools } from "../../src/game-tools.mjs";

test("model-facing emergency and storage calls satisfy the actual runtime validators", () => {
  const catalogue = [
    ["raw_action", rawActionInputSchema],
    ["use_container", useContainerInputSchema],
  ].map(([name, schema]) => ({ name, inputSchema: z.toJSONSchema(schema as z.ZodType) }));
  const tools = gameTools(catalogue);
  const cases: Array<[string, Record<string, unknown>, z.ZodType]> = [
    ["raw_look_at", { x: 1, y: 2, z: 3 }, rawActionInputSchema],
    ["raw_look_angles", { yaw: 0, pitch: 0 }, rawActionInputSchema],
    ["raw_dig", { x: 1, y: 2, z: 3 }, rawActionInputSchema],
    ["raw_place", { block_name: "dirt", x: 1, y: 2, z: 3, face: "up" }, rawActionInputSchema],
    ["raw_swing", {}, rawActionInputSchema],
    ["raw_use_item", {}, rawActionInputSchema],
    ["raw_control", { state: "jump", ticks: 1 }, rawActionInputSchema],
    ["inspect_container", { x: 1, y: 2, z: 3 }, useContainerInputSchema],
    ["use_container", { operation: "deposit", x: 1, y: 2, z: 3, items: [{ item_name: "dirt", count: 1 }] }, useContainerInputSchema],
    ["use_container", { operation: "withdraw", x: 1, y: 2, z: 3, items: [{ item_name: "dirt", count: 1 }] }, useContainerInputSchema],
    ["organize_container", { x: 1, y: 2, z: 3, item_order: ["dirt"] }, useContainerInputSchema],
  ];
  for (const [name, args, schema] of cases) {
    const tool = tools.find((candidate: { name: string }) => candidate.name === name);
    assert.ok(tool, name);
    const result = schema.safeParse(gameArguments(tool, args));
    assert.equal(result.success, true, `${name}: ${result.error?.message}`);
  }
});
