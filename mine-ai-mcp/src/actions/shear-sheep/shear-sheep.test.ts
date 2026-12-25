import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { botFixture, registry } from "../../test-support/bot.js";
import { createShearSheepAction } from "./index.js";

const woolIndex = registry.entitiesByName.sheep!.metadataKeys!.indexOf("wool");
const babyIndex = registry.entitiesByName.sheep!.metadataKeys!.indexOf("baby");

function field() {
  const sheep = { id: 7, name: "sheep", isValid: true, height: 1.3, metadata: [] as unknown[], position: new Vec3(1.5, 64, 0.5) };
  const shears = { name: "shears", count: 1, type: registry.itemsByName.shears!.id };
  const wool = { name: "white_wool", count: 2, type: registry.itemsByName.white_wool!.id };
  const items = [shears];
  const entities: Record<number, unknown> = { 7: sheep };
  const clicks: number[] = [];
  let afterClick = () => {};
  const bot = botFixture({ items, entities }, {
    equip: async () => { Object.assign(bot, { heldItem: shears }); },
    activateEntity: async (target: Bot["entity"]) => {
      clicks.push(target.id);
      sheep.metadata[woolIndex] = 16;
      entities[8] = { id: 8, isValid: true, position: sheep.position.clone(), getDroppedItem: () => wool };
      afterClick();
    },
  });
  const navigation = {
    navigate: async () => {
      if (entities[8]) {
        items.push(wool);
        delete entities[8];
        bot.inventory.emit("updateSlot", 1, null, wool);
      }
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const action = createShearSheepAction(bot, navigation);
  const run = action.begin(action.parse({ count: 2 }), new AbortController().signal, () => {});
  return { action, clicks, run, sheep, setAfterClick: (fn: () => void) => { afterClick = fn; } };
}

test("the foreground shearing action confirms the sheep state and picked-up wool", async () => {
  const fixture = field();
  const result = await fixture.run({});
  assert.equal(result.status, "succeeded");
  assert.equal(result.shearing.gained, 2);
  assert.equal(result.shearing.sheared, 1);
  assert.deepEqual(fixture.clicks, [7]);
  fixture.action.resultSchema.parse(result);
});

test("an interruption after the interaction leaves the same sheep reserved", async () => {
  const fixture = field();
  const reflex = new AbortController();
  fixture.setAfterClick(() => reflex.abort(new Error("body preempted")));
  await assert.rejects(fixture.run({ signal: reflex.signal }), /body preempted/);
  const result = await fixture.run({});
  assert.equal(result.status, "succeeded");
  assert.equal(result.shearing.gained, 2);
  assert.deepEqual(fixture.clicks, [7]);
});

test("a baby or already-sheared target receives no shears interaction", async () => {
  for (const [metadataIndex, flag] of [[babyIndex, true], [woolIndex, 16]] as const) {
    const fixture = field();
    fixture.sheep.metadata[metadataIndex] = flag;
    const result = await fixture.run({});
    assert.equal(result.status, "failed");
    assert.deepEqual(fixture.clicks, []);
  }
});
