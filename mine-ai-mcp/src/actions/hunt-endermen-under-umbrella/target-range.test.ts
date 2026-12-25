import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { RUN_OBJECTIVE_DESCRIPTION } from "../objective/contract.js";
import { HUNT_ENDERMEN_UNDER_UMBRELLA_DESCRIPTION } from "./contract.js";
import { localEndermen, noLocalEndermanReason } from "./hunt-endermen-under-umbrella.js";

function observed(entities: Array<{ id: number; name: string; position: Vec3; isValid?: boolean }>): Bot {
  return { entities: Object.fromEntries(entities.map(entity => [entity.id, { isValid: true, ...entity }])),
    entity: { position: new Vec3(160.56, 65, -489.4) } } as unknown as Bot;
}

test("reports the actual 3D radius and nearest loaded Enderman below the bridge", () => {
  const pillar = new Vec3(160, 65, -490);
  const bot = observed([
    { id: 1, name: "enderman", position: new Vec3(158.71, 50, -498.85) },
    { id: 2, name: "enderman", position: new Vec3(150, 40, -510) },
    { id: 3, name: "enderman", position: new Vec3(160, 65, -490), isValid: false },
  ]);
  assert.equal(localEndermen(bot, pillar).length, 0);
  assert.match(noLocalEndermanReason(bot, pillar), /within 12 blocks in 3D/);
  assert.match(noLocalEndermanReason(bot, pillar), /17\.5 blocks.*158\.7,50\.0,-498\.9/);
  assert.match(HUNT_ENDERMEN_UNDER_UMBRELLA_DESCRIPTION, /within 12 blocks in 3D/);
  assert.match(RUN_OBJECTIVE_DESCRIPTION, /pearls for sheltered Enderman hunting within 12 blocks in 3D/);
});

test("the 12-block boundary stays inclusive and an empty world is explicit", () => {
  const pillar = new Vec3(0, 64, 0);
  const bot = observed([{ id: 1, name: "enderman", position: new Vec3(0, 52, 0) },
    { id: 2, name: "enderman", position: new Vec3(0, 51.9, 0) }]);
  assert.deepEqual(localEndermen(bot, pillar).map(e => e.id), [1]);
  assert.match(noLocalEndermanReason(observed([]), pillar), /No Enderman is currently loaded/);
});
