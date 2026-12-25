import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, type Navigate } from "../../navigation/index.js";
import { botFixture, type FakeStack } from "../../test-support/bot.js";
import { flatWorld, observation, planningStart } from "../../test-support/navigation.js";
import { parseEndPortalRequest, parseNetherPortalRequest } from "./contract.js";
import { personalRespawnObservation, recordPersonalRespawn } from "./respawn-knowledge.js";
import { portalSupplyWarning } from "./portal-policy.js";
import { beginPortalEntry, endRespawnProblem, enterPortalAction } from "./portal-entry.js";

function crossingBot(items: FakeStack[] = []) {
  const controls = new Map<string, boolean>();
  const bot = botFixture(
    { position: { x: -2.5, y: 65, z: 0.5 }, items, blocks: { "0,64,0": "end_portal" } },
    { setControlState: (name: string, value: boolean) => controls.set(name, value) },
  );
  return { bot, controls };
}

const routing = (navigate: Navigate) => ({ navigate });

test("portal action accepts only a server-positioned destination and releases observation with its lifetime", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const result = await enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    {} as never,
    routing(async () => {
        bot.game.dimension = "the_end";
        bot.entity.position.set(100.5, 49, 0.5);
        bot.emit("forcedMove");
        return { status: "stopped", reason: "dimension changed", elapsedMs: 7 };
    }),
    lifetime.signal,
  );
  assert.equal(result.status, "succeeded");
  assert.equal(result.navigation.endDimension, "the_end");
  assert.equal(result.navigation.remainingDistance, null);
  assert.equal(bot.listenerCount("forcedMove"), 1);
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
  assert.equal(bot.listenerCount("death"), 0);
});

test("a distant Nether return approaches an unloaded portal before requiring an observed entry", async () => {
  const bot = botFixture({ dimension: "the_nether", position: { x: 0, y: 65, z: 0 },
    blocks: { "360,64,0": "obsidian", "360,65,0": "nether_portal" } });
  const blockAt = bot.blockAt.bind(bot);
  let portalLoaded = false;
  bot.blockAt = (at, extra) => at.x === 360 && !portalLoaded ? null : blockAt(at, extra);
  const lifetime = new AbortController();
  const goals: string[] = [];
  try {
    const result = await enterPortalAction(bot, parseNetherPortalRequest({ x: 360, y: 65, z: 0 }),
      {}, routing(async ({ goal }) => {
        const world = flatWorld();
        const resolved = goal.resolve(observation());
        assert.equal(resolved.kind, "active");
        goals.push(resolved.revision);
        const near = planningStart({ x: 17, y: 65, z: 0 }).node;
        if (goals.length === 1) {
          assert.equal(resolved.isSatisfied(near, world), true, "the unloaded portal calls for a reachable advance");
          bot.entity.position.set(17, 65, 0);
          portalLoaded = true;
          return { status: "completed", elapsedMs: 2 };
        }
        assert.equal(resolved.isSatisfied(near, world), false);
        assert.equal(resolved.isSatisfied(planningStart({ x: 360, y: 65, z: 0 }).node, world), true);
        bot.game.dimension = "overworld";
        bot.emit("forcedMove");
        return { status: "stopped", reason: "dimension changed", elapsedMs: 1 };
      }), lifetime.signal);
    assert.equal(result.status, "succeeded", result.status === "succeeded" ? "Verify the positioned arrival" : result.error);
    assert.equal(result.navigation.endDimension, "overworld");
    assert.equal(result.navigation.elapsedMs, 3);
    assert.equal(goals.length, 2);
    assert.notEqual(goals[0], goals[1]);
  } finally {
    lifetime.abort();
  }
});

test("Nether arrival waits briefly for the destination chunk after the positioned packet", async () => {
  const bot = botFixture({ dimension: "the_nether", position: { x: 0, y: 65, z: 0 },
    blocks: { "4,65,0": "nether_portal", "33,101,0": "nether_portal" } });
  const read = bot.blockAt.bind(bot);
  let chunkLoaded = false;
  bot.blockAt = (at, extra) => bot.game.dimension === "overworld" && !chunkLoaded ? null : read(at, extra);
  const lifetime = new AbortController();
  let finished = false;
  try {
    const pending = enterPortalAction(bot, parseNetherPortalRequest({ x: 4, y: 65, z: 0 }), {}, routing(async () => {
      bot.game.dimension = "overworld";
      bot.entity.position.set(33.5, 101, 0.5);
      bot.emit("forcedMove");
      return { status: "stopped", reason: "dimension changed", elapsedMs: 1 };
    }), lifetime.signal).then(result => { finished = true; return result; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false, "The position packet precedes the destination chunk.");
    chunkLoaded = true;
    bot.emit("chunkColumnLoad", new Vec3(32, 0, 0));
    const result = await pending;
    assert.equal(result.status, "succeeded");
    assert.equal(bot.blockAt(bot.entity.position.floored())?.name, "nether_portal");
    assert.equal(bot.listenerCount("chunkColumnLoad"), 0);
  } finally { lifetime.abort(); }
});

test("a missing arrival chunk remains optional while death during the wait is terminal", async () => {
  for (const dies of [false, true]) {
    const bot = botFixture({ dimension: "the_nether", position: { x: 0, y: 65, z: 0 },
      blocks: { "4,65,0": "nether_portal" } });
    const read = bot.blockAt.bind(bot);
    bot.blockAt = (at, extra) => bot.game.dimension === "overworld" ? null : read(at, extra);
    const lifetime = new AbortController();
    const keepAlive = setTimeout(() => {}, 3_000);
    let deathTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await enterPortalAction(bot, parseNetherPortalRequest({ x: 4, y: 65, z: 0 }), {}, routing(async () => {
        bot.game.dimension = "overworld";
        bot.entity.position.set(33.5, 101, 0.5);
        bot.emit("forcedMove");
        if (dies) deathTimer = setTimeout(() => bot.emit("death"), 10);
        return { status: "stopped", reason: "dimension changed", elapsedMs: 1 };
      }), lifetime.signal);
      assert.equal(result.status, dies ? "failed" : "succeeded");
      if (dies && result.status === "failed") assert.match(result.error, /PORTAL_DIED/);
      assert.equal(bot.listenerCount("chunkColumnLoad"), 0);
    } finally {
      clearTimeout(keepAlive);
      if (deathTimer) clearTimeout(deathTimer);
      lifetime.abort();
    }
  }
});

test("an unloaded portal approach stops if an intermediate route makes no progress", async () => {
  const bot = botFixture({ dimension: "the_nether" });
  const blockAt = bot.blockAt.bind(bot);
  bot.blockAt = (at, extra) => at.x === 360 ? null : blockAt(at, extra);
  const lifetime = new AbortController();
  let legs = 0;
  try {
    const result = await enterPortalAction(bot, parseNetherPortalRequest({ x: 360, y: 65, z: 0 }), {}, routing(async () => {
      assert.equal(++legs, 1);
      return { status: "completed", elapsedMs: 1 };
    }), lifetime.signal);
    assert.equal(result.status, "failed");
    assert.match(result.error, /NAVIGATION_PORTAL_NO_PROGRESS/);
  } finally {
    lifetime.abort();
  }
});

test("portal action preserves caller cancellation and lifetime cleanup", async () => {
  const { bot } = crossingBot();
  const caller = new AbortController();
  const lifetime = new AbortController();
  const pending = enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    { signal: caller.signal } as never,
    routing(async ({ signal }) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))),
    lifetime.signal,
  );
  caller.abort(new Error("operator cancelled"));
  await assert.rejects(pending, /operator cancelled/);
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
  assert.equal(bot.listenerCount("death"), 0);
});

test("a portal approach settles tool loss before issuing entry and retains navigation resource evidence", async () => {
  const items = [
    { name: "diamond_pickaxe", count: 1, slot: 36 },
    { name: "stone_pickaxe", count: 1, slot: 9 },
  ];
  const { bot, controls } = crossingBot(items);
  const inventory = bot.inventory;
  createMovements(bot);
  const listening = inventory.listenerCount("updateSlot");
  const lifetime = new AbortController();
  try {
    const result = await enterPortalAction(bot,
      parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }), {}, routing(async ({ onToolSelected, stopSignal }) => {
          onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
          items.shift();
          inventory.emit("updateSlot", 36, null);
          await Promise.resolve();
          assert.equal(stopSignal?.aborted, true);
          return { status: "stopped", reason: "tool loss", elapsedMs: 1 };
        }), lifetime.signal);
    assert.equal(result.status, "partial");
    assert.match("error" in result ? result.error : "", /TOOL_TIER_LOST.*stone pickaxe remains/);
    assert.equal(controls.size, 0, "No portal entry was issued after the approach stopped.");
    assert.ok(result.navigation.scaffolding.some((stock) => stock.item === "end_stone"));
    assert.deepEqual(result.navigation.bucketDrops, { count: 0, waterRecovered: 0 });
  } finally { lifetime.abort(); }
  assert.equal(inventory.listenerCount("updateSlot"), listening);
});

test("an immediate return while still inside the arrival portal settles truthfully instead of waiting forever", async () => {
  const { bot } = crossingBot();
  bot.game.dimension = "the_end";
  bot.entity.position.set(0.5, 64, 0.5);
  const result = await enterPortalAction(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0 }),
    {} as never,
    routing(async () => { throw new Error("must not route"); }),
    new AbortController().signal,
  );
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /PORTAL_ALREADY_INSIDE/);
});

test("a crossing observed during takeover resumes with its original destination and receipt", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const attempt = new AbortController();
  let routes = 0;
  const resume = beginPortalEntry(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    routing(async () => {
        routes++;
        bot.game.dimension = "the_end";
        bot.entity.position.set(100.5, 49, 0.5);
        bot.emit("forcedMove");
        attempt.abort(new Error("survival takeover"));
        throw attempt.signal.reason;
    }),
    lifetime.signal,
  );
  await assert.rejects(resume({ signal: attempt.signal } as never), /survival takeover/);
  const result = await resume({} as never);
  assert.equal(result.status, "succeeded");
  assert.equal(result.navigation.startDimension, "overworld");
  assert.equal(result.navigation.endDimension, "the_end");
  assert.equal(routes, 1, "resumption must not reinterpret the End arrival as an Overworld return");
  assert.equal(bot.listenerCount("forcedMove"), 1, "one request lifetime owns one observer");
  lifetime.abort();
  assert.equal(bot.listenerCount("forcedMove"), 0);
});

test("a Nether return interrupted outside can resume inside an adjacent supported cell of its frame", async () => {
  const bot = botFixture({ position: { x: -2.5, y: 64, z: 0.5 }, dimension: "the_nether",
    blocks: { "0,64,0": "nether_portal", "1,64,0": "nether_portal", "1,63,0": "obsidian" } });
  const lifetime = new AbortController(), attempt = new AbortController();
  let routes = 0;
  const resume = beginPortalEntry(bot, parseNetherPortalRequest({ x: 0, y: 64, z: 0 }), routing(async () => {
    routes++;
    bot.entity.position.set(1.5, 64, 0.5);
    attempt.abort(new Error("guarded fallback into the portal"));
    throw attempt.signal.reason;
  }), lifetime.signal);
  try {
    await assert.rejects(resume({ signal: attempt.signal }), /guarded fallback/);
    const crossing = resume({ signal: lifetime.signal });
    bot.game.dimension = "overworld";
    bot.emit("forcedMove");
    const result = await crossing;
    assert.equal(result.status, "succeeded");
    assert.equal(result.navigation.endDimension, "overworld");
    assert.equal(routes, 1);
  } finally { lifetime.abort(); }
});

test("death makes a resumed portal request terminal instead of routing again or reporting timeout", async () => {
  const { bot } = crossingBot();
  const lifetime = new AbortController();
  const attempt = new AbortController();
  let routes = 0;
  const resume = beginPortalEntry(
    bot,
    parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true, allow_low_supplies: true }),
    routing(async () => {
        routes++;
        bot.emit("death");
        attempt.abort(new Error("death takeover"));
        throw attempt.signal.reason;
    }),
    lifetime.signal,
  );
  await assert.rejects(resume({ signal: attempt.signal } as never), /death takeover/);
  const result = await resume({} as never);
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.error : "", /PORTAL_DIED/);
  assert.equal(routes, 1);
  lifetime.abort();
});

test("End guard refuses unknown, distant, and visibly missing bed evidence while allowing the explicit override", () => {
  const bot = botFixture();
  const request = parseEndPortalRequest({ x: 0, y: 64, z: 0 });
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_UNKNOWN/);
  recordPersonalRespawn(bot, { x: 200, y: 64, z: 0 });
  bot.blockAt = () => ({ name: "red_bed" }) as never;
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_DISTANT.*200\.00/);
  bot.blockAt = () => ({ name: "air" }) as never;
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_STALE/);
  const override = parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_distant_respawn: true });
  assert.equal(endRespawnProblem(bot, override, "the_end"), null);
  assert.equal(endRespawnProblem(bot, request, "overworld"), null, "End return is exempt");
});

test("supply thresholds count usable items and exempt return", () => {
  const bot = botFixture();
  const stock = [{ name: "bread", count: 16 }, { name: "arrow", count: 32 }];
  bot.inventory.items = () => stock as never;
  assert.equal(portalSupplyWarning(bot, "the_end"), null);
  stock[0]!.count = 15;
  assert.match(portalSupplyWarning(bot, "the_nether")!, /15\/16/);
  assert.equal(portalSupplyWarning(bot, "overworld"), null);
});

test("Hardcore End admission checks the full bed kit without requiring a shield, arrows, or respawn evidence", async () => {
  const stock = [{ name: "bread", count: 16 }, { name: "white_bed", count: 10 }, { name: "red_bed", count: 2 },
    { name: "obsidian", count: 16 }, { name: "cobblestone", count: 64 }, { name: "diamond_pickaxe", count: 1 }];
  const { bot } = crossingBot(stock);
  const request = parseEndPortalRequest({ x: 0, y: 64, z: 0, allow_low_supplies: true });
  bot.game.hardcore = true;
  assert.equal(endRespawnProblem(bot, request, "the_end"), null);
  assert.equal(portalSupplyWarning(bot, "the_end"), null);
  const lostBlocks = stock[4]!;
  const controller = new AbortController();
  try {
    const depleted = await enterPortalAction(bot, request, {}, routing(async () => {
      lostBlocks.count = 63;
      return { status: "completed", elapsedMs: 1 };
    }), controller.signal);
    assert.equal(depleted.status, "failed");
    if (depleted.status !== "failed") assert.fail();
    assert.match(depleted.error, /Scaffold blocks.*63\/64/);
    stock[2]!.count = 1;
    stock[3]!.count = 15;
    stock.pop();
    const bypass = await enterPortalAction(bot, request, {}, routing(async () => {
      assert.fail("The low-supplies override must not admit a Hardcore crossing.");
    }), controller.signal);
    assert.equal(bypass.status, "failed");
    if (bypass.status !== "failed") assert.fail();
    assert.match(bypass.error, /Beds.*11\/12.*Obsidian.*15\/16.*pickaxe.*0\/1/);
  } finally {
    controller.abort();
  }
  bot.game.hardcore = false;
  assert.match(portalSupplyWarning(bot, "the_end")!, /0\/32 regular arrows/);
  assert.equal(portalSupplyWarning(bot, "the_end", true), null);
  assert.match(endRespawnProblem(bot, request, "the_end")!, /RESPAWN_UNKNOWN/);
});

test("Hardcore Nether admission requires worn protection and cannot be overridden", () => {
  const items: FakeStack[] = [{ name: "bread", count: 16 }, { name: "cobblestone", count: 64 }];
  const ready = botFixture({ items, slots: { 6: { name: "diamond_chestplate" }, 7: { name: "diamond_leggings" }, 8: { name: "golden_boots" } } });
  ready.game.hardcore = true;
  ready.health = 20;
  assert.equal(portalSupplyWarning(ready, "the_nether"), null);
  ready.health = 17.5;
  assert.match(portalSupplyWarning(ready, "the_nether", true)!, /Health \(17\/18\)/);
  const carriedOnly = botFixture({ items: [...items, { name: "diamond_chestplate", count: 1 }] });
  carriedOnly.game.hardcore = true;
  carriedOnly.health = 20;
  assert.match(portalSupplyWarning(carriedOnly, "the_nether", true)!, /chestplate \(0\/1\).*leggings \(0\/1\).*golden boots \(0\/1\)/);
  assert.equal(portalSupplyWarning(carriedOnly, "overworld"), null);
});

test("Hardcore End admission accepts a complete crystal kit without beds", () => {
  const stock: FakeStack[] = [{ name: "bread", count: 24 }, { name: "arrow", count: 32 }, { name: "bow", count: 1 },
    { name: "diamond_sword", count: 1 }, { name: "diamond_pickaxe", count: 1 }, { name: "cobblestone", count: 64 },
    { name: "cobblestone", count: 64 }];
  const bot = botFixture({ items: stock });
  bot.game.hardcore = true;
  assert.equal(portalSupplyWarning(bot, "the_end"), null);
  stock[1]!.count = 31;
  assert.match(portalSupplyWarning(bot, "the_end")!, /Bed kit needs: Beds.*Crystal kit needs: Regular arrows \(31\/32\)/);
});

test("personal respawn knowledge is confirmed separately from world spawn and invalidated by spawnReset", () => {
  const bot = botFixture();
  bot.spawnPoint = new Vec3(0, 64, 0);
  assert.equal(personalRespawnObservation(bot), null);
  recordPersonalRespawn(bot, { x: 100, y: 65, z: 100 });
  assert.deepEqual(personalRespawnObservation(bot)?.position, { x: 100, y: 65, z: 100 });
  assert.deepEqual(bot.spawnPoint, new Vec3(0, 64, 0));
  bot.emit("spawnReset");
  assert.equal(personalRespawnObservation(bot), null);
});
