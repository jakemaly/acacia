import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Vec3 } from "vec3";
import { deferred } from "../../test-support/async.js";
import { botFixture, registry } from "../../test-support/bot.js";
import { blockNamed, worldOf } from "../../test-support/world.js";
import { createDragonBedSkill, protectedBedBlast } from "./dragon-bed.js";

const request = { head: { x: 1, y: 72, z: 0 }, foot: { x: 0, y: 72, z: 0 }, stance: { x: 0, y: 72, z: 2 },
  wait_for_ticks: 5, entity_id: 4 };

function arena(cover: string, footing = "obsidian", healths = [30, 11], phase = 6) {
  const client = Object.assign(new EventEmitter(), { write: () => undefined });
  const arenaBlocks = { "1,72,1": cover, "0,72,0": "red_bed", "1,72,0": "red_bed", "0,71,2": footing };
  const terrain = worldOf(arenaBlocks, { groundY: 71 });
  const blocks = (cell: Vec3) => {
    const block = terrain(cell);
    if (block?.name === "red_bed") block.getProperties = () => ({ part: cell.x === 0 ? "foot" : "head", facing: "east" });
    return block;
  };
  const fields = registry.entitiesByName.ender_dragon.metadataKeys!;
  const metadata = Array<unknown>(fields.length).fill(null);
  const setPhase = (next: number) => { metadata[fields.indexOf("phase")] = next; };
  const setHealth = (next: number) => { metadata[fields.indexOf("health")] = next; };
  setPhase(phase);
  setHealth(healths[0]!);
  const dragon = { id: request.entity_id, name: "ender_dragon", isValid: true, metadata, yaw: 0,
    position: new Vec3(1.5, 73, -6), velocity: new Vec3(0, 0, 0) };
  let releases = 0;
  const clicks: { direction?: Vec3; cursor?: Vec3 }[] = [];
  const items = [{ name: "red_bed", count: healths.length - 1 }];
  const firstRelease = deferred();
  const bot = botFixture({ dimension: "the_end", blocks, position: new Vec3(0.5, 72, 2.5), entities: { 4: dragon }, items }, {
    version: "1.21.4", _client: client,
    placeBlock: async () => {
      arenaBlocks["0,72,0"] = arenaBlocks["1,72,0"] = "red_bed";
      items[0]!.count--;
    },
    activateBlock: async (_block: unknown, direction?: Vec3, cursor?: Vec3) => {
      releases++;
      clicks.push({ direction, cursor });
      arenaBlocks["0,72,0"] = "air";
      arenaBlocks["1,72,0"] = healths.length > 2 ? "fire" : "air";
      setHealth(healths[releases]!);
      if (healths[releases] === 1) setPhase(9);
      client.emit("explosion", { x: 1.5, y: 72.5, z: 0.5 });
      firstRelease.resolve();
    },
  });
  const removeBed = () => { arenaBlocks["0,72,0"] = arenaBlocks["1,72,0"] = "air"; };
  return { bot, dragon, firstRelease: firstRelease.promise, releases: () => releases, clicks, setPhase, setHealth, removeBed };
}

test("a protected bed releases once and settles observed dragon damage after reflex preemption", async () => {
  const { bot, firstRelease, releases } = arena("obsidian");
  assert.equal(protectedBedBlast(bot, bot.entity.position, new Vec3(1.5, 72.5, 0.5)), true);
  const lifetime = new AbortController(), attempt = new AbortController();
  const skill = createDragonBedSkill(bot);
  const run = skill.begin(skill.parse(request), lifetime.signal, () => {});
  const interrupted = run({ signal: attempt.signal });
  await firstRelease;
  assert.equal(releases(), 1);
  attempt.abort(new Error("Reflex acquired the body"));
  await assert.rejects(interrupted, /Reflex acquired/);
  for (let tick = 0; tick < 31; tick++) bot.emit("physicsTick");
  const result = await run({ signal: lifetime.signal });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.bed, { state: "observe_explosion", released: true, explosionObserved: true, bedGone: true,
    dragonDied: false, dragonHealthBefore: 30, dragonHealthAfter: 11, minimumPlayerHealth: 20 });
  assert.equal(releases(), 1);
  lifetime.abort();
  assert.equal(bot.listenerCount("physicsTick"), 0);
  assert.equal(bot._client.listenerCount("explosion"), 0);
});

test("strict one-cycle verifies all bed hits and waits for the airborne death to settle", async () => {
  const { bot, dragon, firstRelease, releases, setHealth } = arena("obsidian", "obsidian", [200, 150, 100, 50, 1], 3);
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  const run = skill.begin(skill.parse({ ...request, one_cycle: true, wait_for_ticks: 120 }), lifetime.signal, () => {});
  const pending = run({ signal: lifetime.signal });
  try {
    await firstRelease;
    for (let tick = 0; tick < 36; tick++) {
      bot.emit("physicsTick");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(releases(), 4);
    setHealth(0);
    bot.emit("entityUpdate", dragon as typeof bot.entity);
    bot.emit("physicsTick");
    const output = await pending;
    assert.equal(output.status, "succeeded");
    assert.equal(output.bed.cycle?.complete, true);
    assert.equal(output.bed.cycle?.healthAtStart, 200);
    assert.equal(output.bed.cycle?.damage, 200);
    assert.deepEqual(output.bed.cycle?.shots.map(shot => [shot.tick, shot.before, shot.after]),
      [[0, 200, 150], [11, 150, 100], [22, 100, 50], [33, 50, 0]]);
  } finally { lifetime.abort(); }
});

test("strict one-cycle never continues into a second approach after departure", async () => {
  const { bot, dragon, firstRelease, releases, setPhase } = arena("obsidian", "obsidian", [200, 150, 100], 3);
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  const run = skill.begin(skill.parse({ ...request, one_cycle: true, wait_for_ticks: 60 }), lifetime.signal, () => {});
  const pending = run({ signal: lifetime.signal });
  try {
    await firstRelease;
    for (const phase of [4, 0, 2, 3]) {
      setPhase(phase);
      bot.emit("entityUpdate", dragon as typeof bot.entity);
    }
    bot.emit("physicsTick");
    const output = await pending;
    assert.equal(output.status, "partial");
    assert.equal(output.bed.cycle?.complete, false);
    assert.equal(output.bed.cycle?.damage, 50);
    assert.match("error" in output ? output.error : "", /original landing window/);
    assert.equal(releases(), 1);
  } finally { lifetime.abort(); }
});

for (const change of [5, -5]) test(`strict one-cycle ${change > 0 ? "accounts for observed crystal healing" : "refuses damage outside a witnessed blast"}`, async () => {
  const { bot, firstRelease, releases, setHealth } = arena("obsidian", "obsidian", [200, 150, 0], 3);
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  const run = skill.begin(skill.parse({ ...request, one_cycle: true, wait_for_ticks: 60 }), lifetime.signal, () => {});
  const pending = run({ signal: lifetime.signal });
  try {
    await firstRelease;
    await new Promise<void>(resolve => setImmediate(resolve));
    setHealth(150 + change);
    for (let tick = 0; tick < 12; tick++) {
      bot.emit("physicsTick");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const output = await pending;
    assert.equal(output.status, change > 0 ? "succeeded" : "partial");
    assert.equal(output.bed.cycle?.complete, change > 0);
    assert.equal(output.bed.cycle?.damage, change > 0 ? 205 : 50);
    assert.equal(output.bed.cycle?.healingObserved, change > 0 ? 5 : 0);
    assert.equal(releases(), change > 0 ? 2 : 1);
  } finally { lifetime.abort(); }
});

for (const spent of [0, 1, 2]) test(`strict reload handles a server-confirmed empty footprint with bed cost ${spent}`, async () => {
  const { bot, firstRelease, releases } = arena("obsidian", "obsidian", [200, 150, 100], 3);
  const originalPlace = bot.placeBlock;
  const orientation: (boolean | undefined)[] = [];
  let placements = 0;
  bot.look = async (_yaw, _pitch, force) => { orientation.push(force); };
  bot.placeBlock = async (support, face) => {
    if (++placements === 1) {
      bot.inventory.items()[0]!.count -= spent;
      throw new Error("Server processed placement, but block at (0, 72, 0) is still air");
    }
    await originalPlace(support, face);
  };
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true, max_beds: 2, wait_for_ticks: 60 }), lifetime.signal, () => {});
    const pending = run({ signal: lifetime.signal });
    await firstRelease;
    for (let tick = 0; tick < 12; tick++) {
      bot.emit("physicsTick");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const output = await pending;
    assert.equal(output.status, "partial");
    assert.equal(output.bed.cycle?.damage, spent <= 1 ? 100 : 50);
    assert.equal(releases(), spent <= 1 ? 2 : 1);
    assert.equal(placements, spent <= 1 ? 2 : 1);
    assert.deepEqual(orientation, spent === 0 ? [true, undefined] : spent === 1 ? [true, true] : [true]);
  } finally { lifetime.abort(); }
});

test("strict one-cycle finishes an already injured dragon", async () => {
  const { bot, releases } = arena("obsidian", "obsidian", [90, 0], 3);
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true }), lifetime.signal, () => {});
    const output = await run({ signal: lifetime.signal });
    assert.equal(output.status, "succeeded");
    assert.equal(output.bed.cycle?.complete, true);
    assert.equal(output.bed.cycle?.healthAtStart, 90);
    assert.equal(output.bed.cycle?.damage, 90);
    assert.equal(releases(), 1);
  } finally { lifetime.abort(); }
});

test("strict one-cycle sends the visible bed face when support occludes the centre", async () => {
  const { bot, clicks } = arena("obsidian", "obsidian", [200, 0], 3);
  const raycast = bot.world.raycast;
  bot.world.raycast = (eye, direction, distance) => {
    if (eye.equals(new Vec3(0.5, 73.62, 2.5))) {
      const centered = new Vec3(0.5, 72.5, 0.5).minus(eye).normalize();
      return direction.distanceTo(centered) < 0.001 ?
        { x: 0, y: 71, z: 0, face: 1, intersect: new Vec3(0.5, 72, 0.5) } :
        { x: 0, y: 72, z: 0, face: 1, intersect: new Vec3(0.5, 72.5625, 0.5) };
    }
    return raycast(eye, direction, distance);
  };
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true }), lifetime.signal, () => {});
    const output = await run({ signal: lifetime.signal });
    assert.equal(output.status, "succeeded");
    assert.deepEqual(clicks, [{ direction: new Vec3(0, 1, 0), cursor: new Vec3(0.5, 0.5625, 0.5) }]);
  } finally { lifetime.abort(); }
});

test("strict one-cycle replaces a shattered armed bed without counting it as an activation", async () => {
  const { bot, removeBed, releases, setPhase } = arena("obsidian", "obsidian", [200, 0], 0);
  const originalPlace = bot.placeBlock;
  let placements = 0;
  bot.placeBlock = async (support, face) => {
    placements++;
    await originalPlace(support, face);
  };
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true, wait_for_ticks: 30 }), lifetime.signal, () => {});
    const pending = run({ signal: lifetime.signal });
    await new Promise<void>(resolve => setImmediate(resolve));
    removeBed();
    setPhase(3);
    for (let tick = 0; tick < 30; tick++) {
      bot.emit("physicsTick");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const result = await pending;
    assert.equal(result.status, "succeeded");
    assert.equal(result.bed.cycle?.bedsUsed, 1);
    assert.equal(placements, 1);
    assert.equal(releases(), 1);
  } finally { lifetime.abort(); }
});

test("strict one-cycle waits through a blocked bed aim and releases once when the face is open", async () => {
  const { bot, releases } = arena("obsidian", "obsidian", [200, 0], 3);
  const worldRay = bot.world.raycast;
  let obscured = true;
  bot.world.raycast = (origin, direction, reach) => {
    if (obscured && origin.equals(new Vec3(0.5, 73.62, 2.5))) return null;
    return worldRay(origin, direction, reach);
  };
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true, wait_for_ticks: 10 }), lifetime.signal, () => {});
    const pending = run({ signal: lifetime.signal });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(releases(), 0);
    obscured = false;
    bot.emit("physicsTick");
    const result = await pending;
    assert.equal(result.status, "succeeded");
    assert.equal(releases(), 1);
  } finally { lifetime.abort(); }
});

test("the automatic bed station settles the bot away from the outer cell edge before releasing", async () => {
  const { bot, releases } = arena("obsidian", "obsidian", [200, 0], 3);
  const read = bot.blockAt;
  const outerFloor = blockNamed("obsidian", new Vec3(1, 71, 2));
  bot.blockAt = (point, extraInfos) => point.floored().equals(outerFloor.position) ?
    outerFloor : read(point, extraInfos);
  bot.entity.position.x = 0.86;
  let movingLeft = false;
  bot.setControlState = (control, on) => { if (control === "left") movingLeft = on; };
  bot.waitForTicks = async () => {
    if (movingLeft) bot.entity.position.x -= 0.12;
    bot.emit("physicsTick");
  };
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  try {
    const run = skill.begin(skill.parse({ ...request, one_cycle: true, center_stance: true, wait_for_ticks: 30 }),
      lifetime.signal, () => {});
    const result = await run({ signal: lifetime.signal });
    assert.equal(result.status, "succeeded");
    assert.ok(Math.abs(bot.entity.position.x - 0.5) <= 0.17);
    assert.equal(movingLeft, false);
    assert.equal(releases(), 1);
  } finally { lifetime.abort(); }
});

test("a visible but destructible barrier does not authorize an End bed explosion", async () => {
  const { bot, releases } = arena("end_stone");
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  const output = await skill.begin(skill.parse(request), lifetime.signal, () => {})({ signal: lifetime.signal });
  lifetime.abort();
  assert.equal(output.status, "failed");
  assert.equal(output.bed.released, false);
  assert.equal(releases(), 0);
});

test("even behind intact cover, a blast-removable floor forbids the shot", async () => {
  const { bot, releases } = arena("obsidian", "end_stone");
  const lifetime = new AbortController();
  const skill = createDragonBedSkill(bot);
  const output = await skill.begin(skill.parse(request), lifetime.signal, () => {})({ signal: lifetime.signal });
  lifetime.abort();
  assert.equal(output.status, "failed");
  assert.match("error" in output ? output.error : "", /footing that survives the blast/);
  assert.equal(releases(), 0);
});
