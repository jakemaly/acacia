import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { botFixture, EQUIPMENT_SLOTS, type FakeStack } from "../../test-support/bot.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/watchers/discarded-items.js";
import { dropItemInputSchema, parseDropItemRequest } from "./contract.js";
import { formatDropItemResult, dropItem, type DropItemDependencies } from "./drop-item.js";

interface DropBotOptions {
  readonly carried: readonly FakeStack[];
  readonly worn?: Partial<Record<"head" | "torso" | "legs" | "feet" | "off-hand", string>>;
  readonly held?: string;
  readonly rejects?: string;
  readonly swallows?: string;
  readonly position?: { x: number; y: number; z: number };
  readonly existingItems?: readonly { id: number; name: string; distance?: number }[];
  readonly spawnsEntityId?: number;
}

function dropBot(options: DropBotOptions) {
  const items = options.carried.map((stack) => ({ ...stack }));
  const slots: Record<number, { name: string } | null> = {};
  for (const [slot, name] of Object.entries(options.worn ?? {})) {
    if (name) slots[EQUIPMENT_SLOTS[slot]!] = { name };
  }

  const removeStack = (stack: FakeStack) => {
    const index = items.indexOf(stack);
    if (index >= 0) items.splice(index, 1);
  };
  const removeFrom = (stack: FakeStack, count: number) => {
    stack.count -= Math.min(stack.count, count);
    if (stack.count === 0) removeStack(stack);
  };

  const itemEntity = (id: number, name: string, distance = 1) => ({
    id,
    name: "item",
    position: new Vec3(0, 64, distance),
    getDroppedItem: () => ({ name }),
  });
  const entities: Record<number, unknown> = {};
  for (const existing of options.existingItems ?? []) {
    entities[existing.id] = itemEntity(existing.id, existing.name, existing.distance);
  }
  const spawnTossed = (name: string) => {
    if (options.spawnsEntityId === undefined) return;
    entities[options.spawnsEntityId] = itemEntity(options.spawnsEntityId, name);
  };

  const bot = botFixture(
    {
      items,
      slots,
      entities,
      position: options.position,
    },
    {
      heldItem: options.held ? { name: options.held } : null,
      tossStack: async (stack: FakeStack) => {
        if (stack.name === options.rejects) throw new Error("server refused");
        if (stack.name === options.swallows) return;
        removeStack(stack);
        spawnTossed(stack.name);
      },
      toss: async (type: number, _metadata: number | null, count: number) => {
        const stack = items.find((candidate) => candidate.type === type);
        if (!stack) return;
        if (stack.name === options.rejects) throw new Error("server refused");
        if (stack.name === options.swallows) return;
        removeFrom(stack, count);
        spawnTossed(stack.name);
      },
    },
  );
  return { bot, items, entities };
}

function deps(overrides: Partial<DropItemDependencies> = {}): DropItemDependencies {
  return {
    navigate: async () => ({ status: "completed", elapsedMs: 10 }) as never,
    breakInPlace: async () => ({ status: "broken" }),
    placeInto: async () => ({ kind: "failed", error: "not placed in this test" }),
    settleMs: 50,
    ...overrides,
  };
}

test("the drop tool exposes no player recipient and admits hole disposal", () => {
  const schema = z.toJSONSchema(dropItemInputSchema) as { properties: Record<string, unknown> };
  assert.equal(Object.hasOwn(schema.properties, "to_player"), false);
  assert.deepEqual(parseDropItemRequest({ items: [{ item_name: "gravel", count: 73 }], in_a_hole: true }).destination,
    { kind: "hole" });
  assert.throws(() => parseDropItemRequest({ items: [{ item_name: "gravel" }], to_player: "Acacia" }));
});

test("drops every stack of an item and reports the inventory delta", async () => {
  const { bot, items } = dropBot({
    carried: [
      { name: "cobblestone", count: 64, type: 1 },
      { name: "cobblestone", count: 12, type: 2 },
      { name: "diamond", count: 3, type: 3 },
    ],
  });

  const result = await dropItem(
    bot,
    parseDropItemRequest({ items: [{ item_name: "cobblestone" }] }),
    {},
    deps(),
    createDiscardedItems(),
  );

  assert.equal(result.status, "succeeded");
  assert.deepEqual(
    result.drop.dropped.map((entry) => [entry.item, entry.dropped, entry.carriedAfter]),
    [["cobblestone", 76, 0]],
  );
  assert.equal(result.drop.freeSlotsBefore, 33);
  assert.equal(result.drop.freeSlotsAfter, 35);
  assert.deepEqual(
    items.map((stack) => stack.name),
    ["diamond"],
  );
});

test("drops only the requested count, leaving the rest carried", async () => {
  const { bot } = dropBot({ carried: [{ name: "cobblestone", count: 64, type: 1 }] });

  const result = await dropItem(
    bot,
    parseDropItemRequest({ items: [{ item_name: "cobblestone", count: 10 }] }),
    {},
    deps(),
    createDiscardedItems(),
  );

  assert.equal(result.status, "succeeded");
  assert.equal(result.drop.dropped[0]?.dropped, 10);
  assert.equal(result.drop.dropped[0]?.carriedAfter, 54);
});

test("never drops worn armour, and refuses the held item without allow_equipped", async () => {
  const { bot, items } = dropBot({
    carried: [
      { name: "iron_chestplate", count: 1, type: 1 },
      { name: "diamond_pickaxe", count: 1, type: 2 },
    ],
    worn: { torso: "iron_chestplate" },
    held: "diamond_pickaxe",
  });

  const result = await dropItem(
    bot,
    parseDropItemRequest({ items: [{ item_name: "iron_chestplate" }, { item_name: "diamond_pickaxe" }] }),
    {},
    deps(),
    createDiscardedItems(),
  );

  assert.equal(result.status, "failed");
  assert.match(result.drop.dropped[0]?.error ?? "", /\[DROP_WORN\].*torso/);
  assert.match(result.drop.dropped[1]?.error ?? "", /\[DROP_HELD\].*allow_equipped/);
  assert.equal(items.length, 2, "nothing was tossed");
});

test("allow_equipped releases the held item but never the worn one", async () => {
  const { bot } = dropBot({
    carried: [
      { name: "iron_chestplate", count: 1, type: 1 },
      { name: "diamond_pickaxe", count: 1, type: 2 },
    ],
    worn: { torso: "iron_chestplate" },
    held: "diamond_pickaxe",
  });

  const result = await dropItem(
    bot,
    parseDropItemRequest({
      items: [{ item_name: "iron_chestplate" }, { item_name: "diamond_pickaxe" }],
      allow_equipped: true,
    }),
    {},
    deps(),
    createDiscardedItems(),
  );

  assert.equal(result.status, "partial");
  assert.match(result.drop.dropped[0]?.error ?? "", /\[DROP_WORN\]/);
  assert.equal(result.drop.dropped[1]?.dropped, 1);
});

test("reports an item that is not carried without touching the others", async () => {
  const { bot } = dropBot({ carried: [{ name: "gravel", count: 4, type: 1 }] });

  const result = await dropItem(
    bot,
    parseDropItemRequest({ items: [{ item_name: "clay_ball" }, { item_name: "gravel" }] }),
    {},
    deps(),
    createDiscardedItems(),
  );

  assert.equal(result.status, "partial");
  assert.match(result.drop.dropped[0]?.error ?? "", /\[DROP_NOT_CARRIED\]/);
  assert.equal(result.drop.dropped[1]?.dropped, 4);
  assert.match(result.error ?? "", /\[DROP_INCOMPLETE\] 1 of 2 items/);
});

test("a toss the server swallows or rejects is reported, not assumed", async () => {
  const gravel = parseDropItemRequest({ items: [{ item_name: "gravel" }] });
  const carried = [{ name: "gravel", count: 4, type: 1 }];

  const swallowed = await dropItem(
    dropBot({ carried, swallows: "gravel" }).bot,
    gravel,
    {},
    deps(),
    createDiscardedItems(),
  );
  assert.equal(swallowed.status, "failed");
  assert.match(swallowed.drop.dropped[0]?.error ?? "", /\[DROP_NOT_OBSERVED\].*gravel x4/);

  const rejected = await dropItem(
    dropBot({ carried, rejects: "gravel" }).bot,
    gravel,
    {},
    deps(),
    createDiscardedItems(),
  );
  assert.equal(rejected.status, "failed");
  assert.match(rejected.drop.dropped[0]?.error ?? "", /\[DROP_REJECTED\].*server refused/);
});

test("registers only what it actually tossed, so a later sweep leaves that alone and nothing else", async () => {
  const cobblestone = parseDropItemRequest({ items: [{ item_name: "cobblestone" }] });
  const carried = [{ name: "cobblestone", count: 64, type: 1 }];

  const { bot, entities } = dropBot({ carried, existingItems: [{ id: 12, name: "diamond" }], spawnsEntityId: 77 });
  const discarded: DiscardedItems = createDiscardedItems();
  const result = await dropItem(bot, cobblestone, {}, deps(), discarded);
  assert.equal(result.status, "succeeded");
  assert.deepEqual([discarded.ignored().has(77), discarded.ignored().has(12)], [true, false]);

  entities[99] = { id: 99, name: "item", position: new Vec3(0, 64, 30), getDroppedItem: () => ({ name: "bone" }) };
  assert.equal(discarded.ignored().has(99), false);

  const swallowed = createDiscardedItems();
  const { bot: silent } = dropBot({
    carried: [{ name: "gravel", count: 4, type: 1 }],
    swallows: "gravel",
    spawnsEntityId: 77,
  });
  const failed = await dropItem(
    silent,
    parseDropItemRequest({ items: [{ item_name: "gravel" }] }),
    {},
    deps(),
    swallowed,
  );
  assert.equal(failed.status, "failed");
  assert.deepEqual([...swallowed.ignored()], []);
});

test("formats the drop, the location, and the pickup warning", () => {
  const markdown = formatDropItemResult({
    status: "succeeded",
    drop: {
      dropped: [{ item: "cobblestone", requested: null, carriedBefore: 64, carriedAfter: 0, dropped: 64 }],
      freeSlotsBefore: 2,
      freeSlotsAfter: 3,
      droppedAt: { x: 100.5, y: 3, z: 92.5 },
      recipient: null,
      hole: null,
      holeClosure: null,
    },
  });

  assert.match(markdown, /Dropped \*\*cobblestone\*\* x64/);
  assert.match(markdown, /Dropped at `100\.5, 3\.0, 92\.5`/);
  assert.match(markdown, /Free slots 2 → 3/);
  assert.match(markdown, /despawn after about five minutes/);
});

test("reports a sealed disposal shaft and a short retreat independently", () => {
  const markdown = formatDropItemResult({
    status: "succeeded",
    drop: {
      dropped: [{ item: "gravel", requested: null, carriedBefore: 8, carriedAfter: 0, dropped: 8 }],
      freeSlotsBefore: 0,
      freeSlotsAfter: 1,
      droppedAt: { x: 826.5, y: 49, z: -366.6 },
      recipient: null,
      hole: new Vec3(826, 47, -367),
      holeClosure: {
        item: "cobblestone",
        placed: 2,
        distance: 2.81,
        error: "[DROP_HOLE_BESIDE] Still 2.81 blocks from the hole: completed after 671 ms",
      },
    },
  });

  assert.match(markdown, /Placed 2 cobblestone in the disposal shaft/);
  assert.match(markdown, /\[DROP_HOLE_BESIDE\] Still 2\.81 blocks/);
  assert.doesNotMatch(markdown, /not fully closed|still open/i);
});
