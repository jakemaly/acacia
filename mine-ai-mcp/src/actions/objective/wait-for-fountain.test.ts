import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import { worldOf } from "../../test-support/world.js";
import { createWaitForFountainSkill } from "./wait-for-fountain.js";

test("an End entry can wait for live rim chunks and resume after a reflex", async () => {
  const natural = worldOf({
    "0,62,0": "bedrock", "0,63,0": "bedrock", "0,64,0": "bedrock", "0,65,0": "bedrock", "0,66,0": "bedrock",
    "3,63,0": "bedrock", "-3,63,0": "bedrock", "0,63,3": "bedrock", "0,63,-3": "bedrock",
  });
  let rimLoaded = false;
  const bot = botFixture({ dimension: "the_end", position: new Vec3(12.5, 64, 0.5),
    blocks: cell => !rimLoaded && (cell.x < 0 || cell.z < 0) ? null : natural(cell) });
  const skill = createWaitForFountainSkill(bot);
  const lifetime = new AbortController(), attempt = new AbortController();
  const run = skill.begin(skill.parse({}), lifetime.signal, () => {});
  try {
    const waiting = run({ signal: attempt.signal });
    attempt.abort(new Error("Survival reflex took the body"));
    await assert.rejects(waiting, /Survival reflex/);
    rimLoaded = true;
    assert.deepEqual(await run({ signal: lifetime.signal }),
      { status: "succeeded", fountain: { x: 0.5, y: 67, z: 0.5 } });
  } finally { lifetime.abort(); }
});
