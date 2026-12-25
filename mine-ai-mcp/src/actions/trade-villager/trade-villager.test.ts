import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Villager, VillagerTrade } from "mineflayer";
import { botFixture, type FakeStack } from "../../test-support/bot.js";
import { tradeVillager, tradeVillagerInputSchema } from "./index.js";
import type { NavigationRuntime } from "../../navigation/index.js";

function scene() {
  const items: FakeStack[] = [{ name: "stick", count: 64, stackSize: 64 }];
  const merchantItems: FakeStack[] = items.map(item => ({ ...item }));
  const bot = botFixture({ items, entities: { 7: { id: 7, name: "villager", isValid: true, position: new Vec3(1, 64, 0) } } });
  const item = (name: string, count: number) => ({ name, count, type: bot.registry.itemsByName[name]!.id, stackSize: 64, metadata: 0, nbt: null });
  const offer = { inputItem1: item("stick", 32), outputItem: item("emerald", 1), inputItem2: null, hasItem2: false,
    realPrice: 32, tradeDisabled: false, nbTradeUses: 0, maximumNbTradeUses: 12 } as VillagerTrade;
  let closed = 0;
  let trades = 0;
  const window = { trades: [offer], inventoryStart: 3, inventoryEnd: 39,
    get slots() { return [null, null, null, ...merchantItems, ...Array(36 - merchantItems.length).fill(null)]; },
    close: async () => { closed++; } } as unknown as Villager;
  bot.openVillager = async () => window;
  bot.trade = async () => {
    trades++;
    offer.nbTradeUses++;
    merchantItems[0]!.count -= 32;
    const existing = merchantItems.find(entry => entry.name === "emerald");
    if (existing) existing.count++; else merchantItems.push({ name: "emerald", count: 1, stackSize: 64 });
  };
  const navigation = { navigate: async () => { throw new Error("already in reach"); } } as unknown as NavigationRuntime;
  const input = { villager_id: 7, operation: "trade" as const, offer_index: 0, input_item: "stick", input_count: 32,
    output_item: "emerald", output_count: 1, count: 2 };
  return { bot, items, offer, window, navigation, input, closed: () => closed, trades: () => trades };
}

test("inspection reports exact live prices and closes the merchant", async () => {
  const s = scene();
  s.offer.realPrice = 27;
  const result = await tradeVillager(s.bot, s.navigation, tradeVillagerInputSchema.parse({ villager_id: 7, operation: "inspect" }), {});
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.trade.offers, [{ index: 0, inputItem: "stick", inputCount: 27, outputItem: "emerald",
    outputCount: 1, remaining: 12, disabled: false, supported: true, reason: null }]);
  assert.equal(s.trades(), 0);
  assert.equal(s.closed(), 1);
});

test("two exchanges spend the stated inputs and verify each inventory gain", async () => {
  const s = scene();
  const result = await tradeVillager(s.bot, s.navigation, tradeVillagerInputSchema.parse(s.input), {});
  assert.equal(result.status, "succeeded");
  assert.equal(result.trade.completed, 2);
  assert.deepEqual([result.trade.inputBefore, result.trade.inputAfter, result.trade.outputBefore, result.trade.outputAfter], [64, 0, 0, 2]);
  assert.equal(s.items[0]!.count, 64, "The player window is stale until the merchant closes.");
  assert.equal(s.trades(), 2);
  assert.equal(s.closed(), 1);
});

test("changed price, disabled offers, second ingredients and item components never spend", async () => {
  for (const change of ["price", "disabled", "second", "components"] as const) {
    const s = scene();
    if (change === "price") s.offer.realPrice = 31;
    if (change === "disabled") s.offer.tradeDisabled = true;
    if (change === "second") s.offer.hasItem2 = true;
    if (change === "components") Reflect.set(s.offer.outputItem, "components", [{ type: "custom_name" }]);
    const result = await tradeVillager(s.bot, s.navigation, tradeVillagerInputSchema.parse(s.input), {});
    assert.equal(result.status, "failed", change);
    assert.equal(s.trades(), 0, change);
    assert.equal(s.closed(), 1, change);
  }
});

test("an unverified first exchange stops without attempting a second", async () => {
  const s = scene();
  let attempts = 0;
  s.bot.trade = async () => { attempts++; };
  const result = await tradeVillager(s.bot, s.navigation, tradeVillagerInputSchema.parse(s.input), {});
  assert.equal(result.status, "failed");
  assert.equal(attempts, 1);
  assert.match(result.error, /not confirmed/);
  assert.equal(s.closed(), 1);
});

test("cancellation closes an open merchant and never repeats an in-flight exchange", async () => {
  const s = scene();
  const abort = new AbortController();
  let attempts = 0;
  s.bot.trade = async () => { attempts++; abort.abort(new Error("reflex takeover")); await new Promise(() => {}); };
  await assert.rejects(tradeVillager(s.bot, s.navigation, tradeVillagerInputSchema.parse(s.input), { signal: abort.signal }), /reflex takeover/);
  assert.equal(attempts, 1);
  assert.equal(s.closed(), 1);
});
