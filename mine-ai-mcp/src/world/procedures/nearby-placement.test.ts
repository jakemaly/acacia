import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import { chooseCell } from "./nearby-placement.js";

test("the nearest clear cell skips one a mob stands in", () => {
  const pig = { id: 48, name: "pig", type: "animal", isValid: true, position: new Vec3(-0.5, 64, 0.5), width: 0.9, height: 0.9 };
  const open = botFixture({ groundY: 63 });
  const crowded = botFixture({ groundY: 63, entities: { 48: pig } });

  const first = chooseCell(open, "cobblestone", 3);
  assert.deepEqual(first?.position, new Vec3(-1, 64, 0), "with nothing in the way the west floor cell is nearest");
  const chosen = chooseCell(crowded, "cobblestone", 3);
  assert.ok(chosen, "another floor cell is just as near");
  assert.notDeepEqual(chosen.position, new Vec3(-1, 64, 0));
  assert.equal(chosen.position.distanceTo(new Vec3(0, 64, 0)), 1);
});

test("at the bottom of a one-wide shaft the cell over the head is chosen", () => {
  const shaft: Record<string, string> = {};
  for (let y = 65; y <= 70; y += 1) shaft[`1614,${y},1579`] = "air";
  const bot = botFixture({ groundY: 70, blocks: shaft, position: new Vec3(1614.51, 65, 1579.45) });

  const chosen = chooseCell(bot, "furnace", 3);
  assert.deepEqual(chosen?.position, new Vec3(1614, 67, 1579));
});

test("the cell over the head is not chosen while a nearer cell is clear", () => {
  const bot = botFixture({ groundY: 63 });
  const chosen = chooseCell(bot, "furnace", 3);
  assert.equal(chosen?.position.y, 64, "open ground keeps a floor cell at feet level");
});

test("a supported clear cell is preferred to a nearer flower for a temporary furnace", () => {
  const bot = botFixture({
    groundY: 63,
    blocks: { "-1,64,0": "dandelion", "0,64,-1": "dandelion", "0,64,1": "dandelion", "1,64,0": "dandelion" },
  });
  const chosen = chooseCell(bot, "furnace", 3);
  assert.ok(chosen);
  assert.equal(bot.blockAt(chosen.position)?.name, "air");
  assert.equal(chosen.position.distanceTo(new Vec3(0, 64, 0)), Math.SQRT2);
  assert.equal(chosen.face.y, 1);
});

test("an eligible plant cell remains a fallback when no clear supported site exists", () => {
  const plants: Record<string, string> = {};
  for (let x = -3; x <= 3; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      for (let y = 64; y <= 66; y += 1) plants[`${x},${y},${z}`] = "dandelion";
    }
  }
  const bot = botFixture({ groundY: 63, blocks: plants });
  const chosen = chooseCell(bot, "furnace", 3);
  assert.deepEqual(chosen?.position, new Vec3(-1, 64, 0));
});
