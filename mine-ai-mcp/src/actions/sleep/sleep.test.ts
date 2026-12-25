import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import { Vec3 } from "vec3";
import minecraftData from "minecraft-data";
import { deferred, nextTurn } from "../../test-support/async.js";
import { botFixture, registry } from "../../test-support/bot.js";
import { createRequire } from "node:module";
import { sleepOutcomes } from "./contract.js";
import { executeSleep, formatSleepResult } from "./sleep.js";

const loadChunk = createRequire(import.meta.url)("prismarine-chunk") as typeof import("prismarine-chunk").default;

function mockBed(name: string, position: Vec3, occupied = false) {
  return {
    name,
    boundingBox: "block",
    position,
    getProperties: () => ({ occupied, facing: "north", part: "head" }),
  };
}

function mockBot(overrides: Record<string, any> = {}) {
  const Chunk = loadChunk("1.21.4");
  const columns = new Map<string, { chunkX: number; chunkZ: number; column: InstanceType<typeof Chunk> }>();
  for (const position of (overrides.beds ?? []) as Vec3[]) {
    const chunkX = Math.floor(position.x / 16);
    const chunkZ = Math.floor(position.z / 16);
    const key = `${chunkX},${chunkZ}`;
    const loaded = columns.get(key) ?? { chunkX, chunkZ, column: new Chunk({ x: chunkX, z: chunkZ }) };
    loaded.column.setBlockStateId(
      position.offset(-chunkX * 16, 0, -chunkZ * 16),
      registry.blocksByName.white_bed!.minStateId,
    );
    columns.set(key, loaded);
  }
  const bot: any = botFixture(
    { username: "sleeper", position: { x: 0, y: 64, z: 0 }, time: { timeOfDay: 14000 } },
    {
      world: { getColumns: () => [...columns.values()] },
      isSleeping: false,
      activateBlock: async () => {},
      sleep: async () => {
        bot.isSleeping = true;
        setTimeout(() => {
          bot.isSleeping = false;
          bot.time.timeOfDay = 0;
          bot.emit("wake");
        }, 20);
      },
      ...overrides,
    },
  );
  return bot;
}

const fakeNavigation = { cancel: () => undefined } as unknown as NavigationRuntime;

test("finds the bed in the diagonal section missed during the run 12 underground return", async () => {
  const bedPos = new Vec3(80, 66, 135);
  const bot = mockBot({
    entity: { position: new Vec3(71.51, 38, 144.49) },
    beds: [bedPos],
    blockAt: (position: Vec3) => (position.equals(bedPos) ? mockBed("white_bed", bedPos) : { name: "air", boundingBox: "empty", position }),
  });
  const navigation = {
    ...fakeNavigation,
    navigate: async () => {
      bot.entity.position = bedPos.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as NavigationRuntime;

  const result = await executeSleep(bot, navigation, {});
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(result.sleep?.bedPosition, { x: 80, y: 66, z: 135 });
});

test("refuses to sleep in the Nether or the End to avoid explosions", async () => {
  const bot = mockBot({ game: { dimension: "the_nether" } });
  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.dimensionUnsafe);
  }
});

test("reports immediately if bot is already sleeping", async () => {
  const bot = mockBot({ isSleeping: true });
  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.asleep, true);
  assert.equal(result.sleep?.observation, sleepOutcomes.alreadySleeping);
});

test("refuses if no bed is nearby and none is in inventory, advising wool and wood", async () => {
  const bot = mockBot({
    beds: [],
    inventory: { items: () => [] },
  });
  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.noBedFound);
  }
});

test("skips occupied beds and chooses an unoccupied one", async () => {
  const occupiedBedPos = new Vec3(2, 64, 0);
  const freeBedPos = new Vec3(3, 64, 0);
  const bot = mockBot({
    time: { timeOfDay: 15000 },
    beds: [occupiedBedPos, freeBedPos],
    blockAt: (pos: Vec3) => {
      if (pos.equals(occupiedBedPos)) {
        return mockBed("red_bed", occupiedBedPos, true);
      }
      if (pos.equals(freeBedPos)) {
        return mockBed("blue_bed", freeBedPos);
      }
      return { name: "air", boundingBox: "empty", position: pos };
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.sleep?.bedPosition, { x: 3, y: 64, z: 0 });
  assert.equal(result.sleep?.morning, true);
});

test("sets respawn point during daytime when night sleep is unavailable", async () => {
  const bedPos = new Vec3(2, 64, 0);
  let activated = false;
  const bot = mockBot({
    time: { timeOfDay: 6000 },
    beds: [bedPos],
    blockAt: (pos: Vec3) => {
      if (pos.equals(bedPos)) return mockBed("white_bed", bedPos);
      return { name: "air", boundingBox: "empty", position: pos };
    },
    activateBlock: async () => {
      activated = true;
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.equal(activated, true);
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.morning, false);
  assert.equal(result.sleep?.asleep, false);
  assert.equal(result.sleep?.timeOfDay, 6000);
  assert.equal(result.sleep?.ticksUntilNight, 6542);
  assert.equal(result.sleep?.minutesUntilNight, 6542 / 20 / 60);
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(6000));
  assert.equal(result.sleep?.warning, sleepOutcomes.noBedInInventory("white_bed", bedPos));
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Respawn point set at the bed/);
  assert.match(markdown, /Respawn set: true/);
  assert.match(markdown, /Ticks until night: 6542/);
  assert.match(markdown, /Time until night at 20 ticks\/second: 5\.45 minutes/);
  assert.match(markdown, /Bed: `2, 64, 0`/);
  assert.match(markdown, /Bed reminder/);
  assert.match(markdown, /collect_block/);
});

test("does not warn when another bed remains in inventory", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const bot = mockBot({
    time: { timeOfDay: 6000 },
    inventory: { items: () => [{ name: "cyan_bed", count: 1 }] },
    beds: [bedPos],
    blockAt: (pos: Vec3) =>
      pos.equals(bedPos) ? mockBed("white_bed", bedPos) : { name: "air", boundingBox: "empty", position: pos },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.warning, undefined);
  assert.doesNotMatch(formatSleepResult(result), /Bed reminder/);
});

test("does not claim a daytime respawn point when activation is rejected", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const bot = mockBot({
    time: { timeOfDay: 6000 },
    beds: [bedPos],
    blockAt: (pos: Vec3) =>
      pos.equals(bedPos) ? mockBed("white_bed", bedPos) : { name: "air", boundingBox: "empty", position: pos },
    activateBlock: async () => {
      throw new Error("server refused interaction");
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "failed");
  assert.equal(result.sleep?.respawnSet, false);
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.respawnRejected("server refused interaction"));
  }
});

test("sleeps through the night and wakes up in the morning", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const metadataKeys = ["pose", "sleeping_pos"];
  const bot = mockBot({
    time: { timeOfDay: 15000 },
    registry: { ...minecraftData("1.21.4"), entitiesByName: { player: { metadataKeys } } },
    players: {
      sleeper: { entity: { metadata: [] } },
      Alice: { entity: { metadata: [2, null] } },
      Bob: { entity: { metadata: [0, null] } },
      Carol: { entity: null },
    },
    beds: [bedPos],
    blockAt: (pos: Vec3) => {
      if (pos.equals(bedPos)) return mockBed("red_bed", bedPos);
      return { name: "air", boundingBox: "empty", position: pos };
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.morning, true);
  assert.equal(result.sleep?.timeOfDay, 0);
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.observation, sleepOutcomes.sleptMorning);
  assert.equal("otherPlayers" in (result.sleep ?? {}), false);
  assert.doesNotMatch(formatSleepResult(result), /Alice|Bob|Carol/);
});

test("keeps waiting for morning if the bot leaves bed early", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const controller = new AbortController();
  const bot = mockBot({
    time: { timeOfDay: 15000 },
    beds: [bedPos],
    blockAt: (pos: Vec3) =>
      pos.equals(bedPos) ? mockBed("red_bed", bedPos) : { name: "air", boundingBox: "empty", position: pos },
    sleep: async () => {
      bot.isSleeping = true;
      lyingDown.resolve();
    },
  });
  const lyingDown = deferred();

  let settled = false;
  const execution = executeSleep(bot, fakeNavigation, {}, controller.signal).finally(() => {
    settled = true;
  });
  await lyingDown.promise;
  await nextTurn();
  bot.isSleeping = false;
  bot.emit("wake");
  await nextTurn();

  assert.equal(settled, false);
  controller.abort();
  await assert.rejects(execution, { name: "AbortError" });
});

test("reports an observed nearby hostile instead of Mineflayer's generic sleep timeout", async () => {
  const bedPos = new Vec3(2, 64, 0);
  let sleepCalled = false;
  const bot = mockBot({
    beds: [bedPos],
    blockAt: (pos: Vec3) =>
      pos.equals(bedPos) ? mockBed("white_bed", bedPos) : { name: "air", boundingBox: "empty", position: pos },
    entities: {
      17: {
        type: "hostile",
        name: "zombie",
        position: new Vec3(4.5, 64, 1),
      },
    },
    sleep: async () => {
      sleepCalled = true;
      throw new Error("bot is not sleeping");
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "failed");
  assert.equal(sleepCalled, false);
  if (result.status === "failed") {
    assert.match(result.error, /^\[BED_HOSTILES_NEARBY\]/);
    assert.match(result.error, /zombie \(2\.69 blocks\)/);
    assert.equal(result.sleep?.nearbyHostiles?.[0]?.name, "zombie");
  }
  assert.match(formatSleepResult(result), /Nearby hostile mobs/);
  assert.match(formatSleepResult(result), /`4, 64, 1`/);
});

test("places a carried bed and sleeps in it when no bed is around", async () => {
  let placedPos: Vec3 | null = null;
  let bedPlaced = false;
  const bot = mockBot({
    time: { timeOfDay: 15000 },
    beds: [],
    inventory: {
      items: () => (bedPlaced ? [] : [{ name: "cyan_bed", count: 1 }]),
    },
    blockAt: (pos: Vec3) => {
      const offset = placedPos ? pos.minus(placedPos) : null;
      if (offset && offset.y === 0 && Math.abs(offset.x) + Math.abs(offset.z) <= 1) {
        return mockBed("cyan_bed", pos);
      }
      if (pos.y === 63) {
        return { name: "stone", boundingBox: "block", position: pos };
      }
      return { name: "air", boundingBox: "empty", position: pos };
    },
    _placeBlockWithOptions: async (support: any) => {
      placedPos = support.position.offset(0, 1, 0);
      bedPlaced = true;
    },
  });

  const result = await executeSleep(bot, fakeNavigation, {});

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(result.sleep?.morning, true);
  assert.match(result.sleep?.warning ?? "", /No bed remains in inventory/);
  assert.match(result.sleep?.warning ?? "", /cyan_bed/);
  assert.match(result.sleep?.warning ?? "", /collect_block/);
});

test("skips an existing bed whose wake area intersects the observed portal", async () => {
  const unsafe = new Vec3(2, 64, 0), safe = new Vec3(8, 64, 0);
  let used: Vec3 | null = null;
  const bot = mockBot({ time: { timeOfDay: 6000 }, beds: [unsafe, safe],
    blockAt: (pos: Vec3) => {
      if (pos.equals(unsafe) || pos.equals(safe)) return mockBed("white_bed", pos);
      if (pos.equals(new Vec3(2, 64, -1))) return { name: "nether_portal", position: pos };
      return { name: "air", position: pos };
    },
    activateBlock: async (bed: { position: Vec3 }) => { used = bed.position; },
  });
  const navigation = { ...fakeNavigation, navigate: async () => {
    bot.entity.position = safe.offset(-1, 0, 0); return { status: "completed", elapsedMs: 0 };
  } } as NavigationRuntime;
  const result = await executeSleep(bot, navigation, {});
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(used, safe);
});

test("refuses a newly unsafe bed before using it after the approach", async () => {
  const bed = new Vec3(8, 64, 0);
  let portal = false, used = false;
  const bot = mockBot({ beds: [bed], time: { timeOfDay: 6000 },
    blockAt: (pos: Vec3) => pos.equals(bed) ? mockBed("white_bed", pos)
      : ({ name: portal && pos.equals(bed.offset(0, 0, -1)) ? "end_portal" : "air", position: pos }),
    activateBlock: async () => { used = true; },
  });
  const navigation = { ...fakeNavigation, navigate: async () => {
    bot.entity.position = bed.offset(-1, 0, 0); portal = true;
    return { status: "completed", elapsedMs: 0 };
  } } as NavigationRuntime;
  const result = await executeSleep(bot, navigation, {});
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /portal/);
  assert.equal(used, false);
});

test("selects a portal-safe footprint before consuming a carried bed", async () => {
  let placed: Vec3 | null = null, consumed = false;
  const portal = new Vec3(2, 64, 0);
  const bot = mockBot({ time: { timeOfDay: 15000 }, beds: [],
    inventory: { items: () => consumed ? [] : [{ name: "cyan_bed", count: 1 }] },
    blockAt: (pos: Vec3) => {
      if (pos.equals(portal)) return { name: "nether_portal", boundingBox: "empty", position: pos };
      const offset = placed ? pos.minus(placed) : null;
      if (offset && offset.y === 0 && Math.abs(offset.x) + Math.abs(offset.z) <= 1) return mockBed("cyan_bed", pos);
      return { name: pos.y === 63 ? "stone" : "air", boundingBox: pos.y === 63 ? "block" : "empty", position: pos };
    },
    _placeBlockWithOptions: async (support: { position: Vec3 }) => { placed = support.position.offset(0, 1, 0); consumed = true; },
  });
  const result = await executeSleep(bot, fakeNavigation, {});
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  const actual = placed as Vec3 | null;
  assert.ok(actual);
  assert.ok(Math.abs(actual.x - portal.x) > 1 || Math.abs(actual.z - portal.z) > 1 || Math.abs(actual.y - portal.y) > 2);
});

test("refuses an unobserved wake area instead of treating it as safe", async () => {
  const bed = new Vec3(1, 64, 0);
  let used = false;
  const bot = mockBot({ beds: [bed], inventory: { items: () => [] },
    blockAt: (pos: Vec3) => pos.equals(bed) ? mockBed("white_bed", pos)
      : pos.equals(bed.offset(0, 0, -1)) ? null : { name: "air", position: pos },
    sleep: async () => { used = true; },
  });
  const result = await executeSleep(bot, fakeNavigation, {});
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /portal-safe/);
  assert.equal(used, false);
});

test("does not use a bed removed while approaching", async () => {
  const bed = new Vec3(8, 64, 0);
  let removed = false, used = false;
  const bot = mockBot({ beds: [bed], time: { timeOfDay: 6000 },
    blockAt: (pos: Vec3) => pos.equals(bed) && !removed ? mockBed("white_bed", pos) : { name: "air", position: pos },
    activateBlock: async () => { used = true; },
  });
  const navigation = { ...fakeNavigation, navigate: async () => {
    bot.entity.position = bed.offset(-1, 0, 0); removed = true;
    return { status: "completed", elapsedMs: 0 };
  } } as NavigationRuntime;
  const result = await executeSleep(bot, navigation, {});
  assert.equal(result.status, "failed");
  assert.equal(used, false);
});
