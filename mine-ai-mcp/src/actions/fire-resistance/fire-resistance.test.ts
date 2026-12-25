import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { ActionRunner } from "../../runner/action-runner.js";
import { botFixture, type FakeStack } from "../../test-support/bot.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFireResistanceAction } from "./fire-resistance.js";

const potion = (id: number, slot: number): FakeStack => ({
  name: "potion", count: 1, slot,
  componentMap: new Map([["potion_contents", { type: "potion_contents", data: { potionId: id, customEffects: [] } }]]),
});

test("drinks only standard fire resistance and verifies the bot's effect at full hunger", async () => {
  const water = potion(0, 36);
  const fire = potion(11, 11);
  const items = [water, fire];
  let equipped = false;
  const bot = botFixture({ items, slots: { 11: fire, 36: water } }, {
    version: "1.21.4", deactivateItem() {}, clearControlStates() {}, quickBarSlot: 0, heldItem: water,
    clickWindow: async (slot: number, button: number, mode: number) => {
      assert.deepEqual([slot, button, mode], [11, 0, 2]);
      equipped = true;
      fire.slot = 36;
      water.slot = 11;
      bot.heldItem = bot.inventory.slots[11];
    },
    consume: async () => {
      assert.equal(equipped, true);
      assert.equal(bot.heldItem, fire);
      assert.equal(bot.food, 20);
      items.splice(1, 1, { name: "glass_bottle", count: 1, slot: 36 });
      bot.inventory.emit("updateSlot", 36);
      const effect = { id: 11, amplifier: 0, duration: 3600 };
      bot.entity.effects[11] = effect;
      bot.emit("entityEffect", bot.entity, effect);
    },
  });
  const action = createFireResistanceAction(bot, { cancel() {} } as unknown as NavigationRuntime);
  const result = await new ActionRunner().run(action, { operation: "drink" });
  assert.equal(result.result.status, "succeeded");
  assert.equal(result.result.fireResistance.effectTicks, 3600);
  assert.equal(items[0]?.slot, 11);
});

test("resumes a compatible awkward batch without nether wart and verifies the retrieved potions on reopen", async () => {
  const cream = { name: "magma_cream", count: 1, slot: 5 };
  const items: FakeStack[] = [cream];
  const client = new EventEmitter();
  const slots: (FakeStack | null)[] = Array.from({ length: 41 }, () => null);
  slots[0] = potion(3, 0);
  slots[1] = potion(3, 1);
  slots[5] = cream;
  const window = Object.assign(new EventEmitter(), {
    id: 2, type: "minecraft:brewing_stand", inventoryStart: 5, inventoryEnd: 41, slots,
    selectedItem: null as FakeStack | null, items: () => slots.slice(5).filter((item) => item !== null),
  });
  let opens = 0;
  const inserts: string[] = [];
  const property = (field: number, value: number) => client.emit("craft_progress_bar", { windowId: 2, property: field, value });
  const bot = botFixture({ items, blocks: { "0,64,1": "brewing_stand" } }, {
    version: "1.21.4", deactivateItem() {}, clearControlStates() {}, currentWindow: null, _client: client,
    activateBlock: async () => {
      opens++;
      bot.currentWindow = window as unknown as NonNullable<typeof bot.currentWindow>;
      bot.emit("windowOpen", bot.currentWindow);
      property(0, 0);
      property(1, 19);
    },
    closeWindow: () => { bot.currentWindow = null; },
    clickWindow: async (slot: number, button: number) => {
      assert.equal(button, 0);
      if (slot === 5) {
        window.selectedItem = slots[slot];
        slots[slot] = null;
        return;
      }
      assert.equal(slot, 3);
      assert.equal(window.selectedItem, cream);
      inserts.push(cream.name);
      slots[slot] = window.selectedItem;
      window.selectedItem = null;
      items.length = 0;
      property(0, 400);
      property(1, 18);
      setImmediate(() => {
        slots[slot] = null;
        slots[0] = potion(11, 0);
        slots[1] = potion(11, 1);
        property(0, 0);
      });
    },
    putAway: async (slot: number) => {
      const item = slots[slot];
      assert.ok(item);
      slots[slot] = null;
      const carried = { ...item, slot: 5 + items.length };
      slots[Number(carried.slot)] = carried;
      items.push(carried);
    },
  });
  const runner = new ActionRunner();
  const action = createFireResistanceAction(bot, { cancel() {} } as unknown as NavigationRuntime);
  const request = { operation: "brew", count: 2, stand: { x: 0, y: 64, z: 1 } };
  const occupied = await runner.run(action, request);
  assert.equal(occupied.result.status, "failed");
  assert.match(occupied.result.error ?? "", /BREW_STAND_OCCUPIED/);
  assert.deepEqual(inserts, []);

  const resumed = await runner.run(action, { ...request, resume: true });
  assert.equal(resumed.result.status, "succeeded");
  assert.deepEqual(resumed.result.fireResistance, {
    operation: "brew", stand: request.stand, carriedBefore: 0, carriedAfter: 2, effectTicks: null,
  });
  assert.deepEqual(inserts, ["magma_cream"]);
  assert.equal(opens, 3);
  assert.equal(bot.currentWindow, null);
});

for (const mode of ["stale components", "post-close loss"]) {
 test(`a verified batch with ${mode} never produces a false receipt`, async () => {
  const stale = [potion(0, 9), potion(0, 10), potion(0, 11)];
  const client = new EventEmitter();
  let closes = 0;
  const slots: (FakeStack | null)[] = Array.from({ length: 41 }, () => null);
  for (let i = 0; i < 3; i++) slots[i] = potion(11, i);
  const window = Object.assign(new EventEmitter(), {
    id: 2, type: "minecraft:brewing_stand", inventoryStart: 5, inventoryEnd: 41, slots,
    selectedItem: null, items: () => slots.slice(5).filter((item) => item !== null),
  });
  const bot = botFixture({ items: stale, slots: { 9: stale[0]!, 10: stale[1]!, 11: stale[2]! }, blocks: { "0,64,1": "brewing_stand" } }, {
    version: "1.21.4", deactivateItem() {}, clearControlStates() {}, currentWindow: null, _client: client,
    activateBlock: async () => {
      bot.currentWindow = window as unknown as NonNullable<typeof bot.currentWindow>;
      bot.emit("windowOpen", bot.currentWindow);
      client.emit("craft_progress_bar", { windowId: 2, property: 0, value: 0 });
      client.emit("craft_progress_bar", { windowId: 2, property: 1, value: 19 });
    },
    closeWindow: () => {
      if (closes === 1) {
        for (let slot = 5; slot < 8; slot++) assert.equal(slots[slot]?.slot, slot, "open stand slot remains intact");
      }
      bot.currentWindow = null;
      closes += 1;
      if (mode === "post-close loss" && closes === 2) {
        stale.pop();
        bot.inventory.slots[11] = null;
      }
    },
    putAway: async (slot: number) => {
      slots[5 + slot] = slots[slot];
      slots[5 + slot]!.slot = 5 + slot;
      slots[slot] = null;
    },
  });
  Object.assign(bot.inventory, {
    inventoryStart: 9,
    updateSlot(slot: number, item: FakeStack) {
      item.slot = slot;
      bot.inventory.slots[slot] = item as never;
      stale[slot - 9] = item;
      bot.inventory.emit("updateSlot", slot);
    },
  });
  const action = createFireResistanceAction(bot, { cancel() {} } as unknown as NavigationRuntime);
  const result = await new ActionRunner().run(action, { operation: "brew", count: 3, resume: true, stand: { x: 0, y: 64, z: 1 } });
  if (mode === "post-close loss") {
    assert.equal(result.result.status, "failed");
    assert.match(result.result.error ?? "", /BREW_RETRIEVAL_UNCONFIRMED/);
    assert.ok("fireResistance" in result.result);
    assert.equal(result.result.fireResistance.carriedAfter, 2);
  } else {
    assert.equal(result.result.status, "succeeded");
    assert.equal(result.result.fireResistance.carriedAfter, 3);
    assert.deepEqual(stale.map(item => (item.componentMap as Map<string, { data: { potionId: number } }>).get("potion_contents")?.data.potionId), [11, 11, 11]);
  }
 });
}
