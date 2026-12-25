import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { ActionRunner } from "../../runner/action-runner.js";
import { fortressReturnTarget } from "../../survival/state/fortress-return.js";
import { botFixture } from "../../test-support/bot.js";
import { deferred } from "../../test-support/async.js";
import { actionResultSchema, defineAction, type ActionContext, type ActionResult, type RequestExecution } from "../action.js";
import type { ExploreFrontierResult, FortressEvidence } from "../explore-frontier/contract.js";
import { collectBlockInputSchema } from "../collect-block/contract.js";
import { objectiveSchema } from "./contract.js";
import { createRunObjectiveAction } from "./index.js";
import { NETHER_SCAFFOLD_STOCK, objectiveRoute, stockedRoute } from "./routes.js";

const inputSchema = z.looseObject({});
const resultSchema = actionResultSchema({});
const task = (name: string, execute: (request: Record<string, unknown>, context: ActionContext) => Promise<ActionResult>) => defineAction({
  name, description: name, inputSchema, resultSchema, parse: input => inputSchema.parse(input), formatResult: result => result.status,
  execution: { kind: "task" }, execute,
});
const resumable = (name: string, begin: () => RequestExecution<ActionResult>) => defineAction({
  name, description: name, inputSchema, resultSchema, parse: input => inputSchema.parse(input), formatResult: result => result.status,
  execution: { kind: "resumable_task" }, begin,
});

function routeResult(output: Awaited<ReturnType<ActionRunner["run"]>>) {
  assert.ok("objective" in output.result);
  return output.result.objective as import("./contract.js").ObjectiveResult["objective"];
}

const resume = async () => ({ value: null, continuation: { kind: "resume" as const } });

test("prepare forwards and labels an exact mined product", async () => {
  const bot = botFixture();
  const collect = task("collect_block", async (request) => {
    assert.equal(request.block_name, "gravel");
    assert.equal(request.item_name, "flint");
    assert.equal(request.count, 1);
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [collect]);
  const output = await new ActionRunner().run(action, { objective: {
    kind: "prepare", gather: [{ block_name: "gravel", item_name: "flint", count: 1 }],
  } });
  assert.equal(output.result.status, "succeeded");
  assert.equal(routeResult(output).steps[0]!.name, "Collect 1 flint from gravel");
});

async function awaitAbort(signal?: AbortSignal): Promise<never> {
  assert.ok(signal);
  signal.throwIfAborted();
  await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  throw signal.reason;
}

test("a journey keeps one admitted action and one live child through a reflex", async () => {
  const bot = botFixture();
  const runner = new ActionRunner();
  const started = deferred();
  const releaseReflex = deferred();
  let starts = 0;
  let attempts = 0;
  const navigate = resumable("navigate", () => {
    const child = ++starts;
    return async ({ signal }) => {
      assert.equal(runner.status().activeAction?.action, "run_objective");
      if (++attempts === 1) {
        started.resolve();
        return awaitAbort(signal);
      }
      assert.equal(child, attempts - 1, "the first child was not recreated on resume");
      return { status: "succeeded" };
    };
  });
  const action = createRunObjectiveAction(bot, () => [navigate]);
  const request = { objective: { kind: "journey", waypoints: [{ x: 10, z: 10 }, { x: 20, z: 10 }] } };
  const pending = runner.run(action, request, undefined, 1, "journey-1");
  await started.promise;
  const concurrent = await runner.run(action, request);
  assert.equal(concurrent.result.status, "failed");
  assert.equal(runner.claim("hostile_reflex", "hostile contact", async () => {
    await releaseReflex.promise;
    return resume();
  }).kind, "claimed");
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(runner.request()?.state.kind, "suspended");
    assert.equal((runner.request()?.evidence?.checkpoint as { phase: string }).phase, "working");
  } finally { releaseReflex.resolve(); }
  const output = await pending;
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(routeResult(output).steps.map(step => step.status), ["succeeded", "succeeded"]);
  assert.equal(starts, 2);
  assert.equal(attempts, 3);
  assert.deepEqual(output.interruptions, ["hostile contact"]);
  assert.equal(runner.status().owner, "idle");
  assert.equal(action.outputSchema.safeParse(output).success, true);
});

test("an interrupted one-shot craft does not repeat unverified inventory effects", async () => {
  const bot = botFixture();
  const runner = new ActionRunner();
  const started = deferred();
  let crafts = 0;
  const walk = task("navigate", async () => ({ status: "succeeded" }));
  const craft = task("craft_item", async (_request, { signal }) => {
    ++crafts;
    started.resolve();
    return awaitAbort(signal);
  });
  const action = createRunObjectiveAction(bot, () => [walk, craft]);
  const pending = runner.run(action, { objective: { kind: "prepare", workstation: { x: 20, z: 10 },
    craft: { items: [{ item_name: "shield", count: 2 }] } } });
  await started.promise;
  assert.equal(runner.claim("hostile_reflex", "hostile contact", resume).kind, "claimed");
  const output = await pending;
  assert.equal(output.result.status, "partial");
  assert.equal(crafts, 1);
  assert.deepEqual(routeResult(output).steps.map(step => step.status), ["succeeded", "unknown"]);
  assert.match(routeResult(output).blocked ?? "", /Inspect the observed inventory/);
});

test("fortress sortie collects only the observed inventory deficit and verifies the Overworld return", async () => {
  const items = [{ name: "blaze_rod", count: 2 }];
  const bot = botFixture({ items, dimension: "the_nether", blocks: { "4,60,9": "nether_portal" } });
  const commands: string[] = [];
  const hunt = task("collect_mob_drop", async (request) => {
    assert.equal(request.count, 1);
    assert.equal(fortressReturnTarget(bot), null, "hunting cannot claim guarded return behavior");
    commands.push("hunt");
    items[0]!.count += 1;
    return { status: "succeeded" };
  });
  const portal = task("enter_nether_portal", async (request) => {
    assert.deepEqual(request, { x: 4, y: 60, z: 9 });
    assert.deepEqual(fortressReturnTarget(bot), request);
    commands.push("return");
    bot.game.dimension = "overworld";
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [hunt, portal]);
  const output = await new ActionRunner().run(action, { objective: { kind: "fortress_sortie", rods: 3, return_portal: { x: 4, y: 60, z: 9 } } });
  assert.equal(output.result.status, "succeeded");
  assert.equal(fortressReturnTarget(bot), null);
  assert.deepEqual(commands, ["hunt", "return"]);
  assert.deepEqual(routeResult(output).verified, { rods: 3, target: 3, returned: true, returnPortal: { x: 4, y: 60, z: 9 } });
});

test("Nether entry reports a loaded return portal in the destination dimension", async () => {
  const bot = botFixture({ blocks: { "3,65,9": "nether_portal", "8,67,12": "nether_portal" } });
  const portal = task("enter_nether_portal", async () => {
    bot.game.dimension = "the_nether";
    bot.entity.position = new Vec3(8.5, 67, 12.5);
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [portal]);
  const output = await new ActionRunner().run(action, { objective: { kind: "nether_portal", frame: { x: 3, y: 65, z: 9 }, enter: true } });
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(routeResult(output).verified, { portal: { x: 3, y: 65, z: 9 }, from: "overworld", arrived: "the_nether", returnPortal: { x: 8, y: 67, z: 12 } });
});

test("a Nether portal objective lights a frame and verifies the Overworld crossing", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "8,67,12": "nether_portal" } });
  const commands: string[] = [];
  const build = task("build_structure", async (request) => {
    assert.deepEqual(request, { portal_frame: { x: 3, y: 65, z: 9, axis: "z" } });
    commands.push("build");
    return { status: "succeeded" };
  });
  const activate = task("activate_portal", async (request) => {
    assert.deepEqual(request, { x: 3, y: 65, z: 8 });
    commands.push("activate");
    return { status: "succeeded" };
  });
  const enter = task("enter_nether_portal", async (request) => {
    assert.deepEqual(request, { x: 3, y: 65, z: 9, allow_low_supplies: false });
    commands.push("enter");
    bot.game.dimension = "overworld";
    bot.entity.position = new Vec3(8.5, 67, 12.5);
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [build, activate, enter]);
  const output = await new ActionRunner().run(action, { objective: {
    kind: "nether_portal", frame: { x: 3, y: 65, z: 9, axis: "z" }, enter: true,
  } });
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(commands, ["build", "activate", "enter"]);
  assert.deepEqual(routeResult(output).verified, { portal: { x: 3, y: 65, z: 9 }, from: "the_nether",
    arrived: "overworld", returnPortal: { x: 8, y: 67, z: 12 } });
});

test("a Nether portal objective does not claim a return when no dimension crossing is observed", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "3,65,9": "nether_portal" } });
  let entries = 0;
  const enter = task("enter_nether_portal", async () => { entries++; return { status: "succeeded" }; });
  const action = createRunObjectiveAction(bot, () => [enter]);
  const output = await new ActionRunner().run(action, { objective: {
    kind: "nether_portal", frame: { x: 3, y: 65, z: 9 }, enter: true,
  } });
  assert.notEqual(output.result.status, "succeeded");
  assert.equal(entries, 1);
  assert.match(routeResult(output).blocked ?? "", /Overworld arrival was not observed/);
  assert.equal(routeResult(output).verified, null);
});

test("a lit Nether portal crosses directly to the Overworld without rebuilding", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "3,65,9": "nether_portal" } });
  const enter = task("enter_nether_portal", async (request) => {
    assert.deepEqual(request, { x: 3, y: 65, z: 9, allow_low_supplies: false });
    bot.game.dimension = "overworld";
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [enter]);
  const output = await new ActionRunner().run(action, { objective: {
    kind: "nether_portal", frame: { x: 3, y: 65, z: 9 }, enter: true,
  } });
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(routeResult(output).steps.map(step => step.action), ["enter_nether_portal"]);
  assert.deepEqual(routeResult(output).verified, { portal: { x: 3, y: 65, z: 9 }, from: "the_nether",
    arrived: "overworld", returnPortal: null });
});

test("a Nether portal objective can build without entering and rejects the End", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "3,65,9": "nether_portal" } });
  const action = createRunObjectiveAction(bot, () => []);
  const request = { objective: { kind: "nether_portal", frame: { x: 3, y: 65, z: 9 } } };
  const output = await new ActionRunner().run(action, request);
  assert.equal(output.result.status, "succeeded");
  assert.deepEqual(routeResult(output).verified, { portal: { x: 3, y: 65, z: 9 }, dimension: "the_nether" });
  bot.game.dimension = "the_end";
  const rejected = await new ActionRunner().run(action, request);
  assert.notEqual(rejected.result.status, "succeeded");
  assert.match(routeResult(rejected).blocked ?? "", /Overworld or the Nether/);
});

test("a fortress blocker still returns through the recorded portal and reports partial progress", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "4,60,9": "nether_portal" } });
  const hunt = task("collect_mob_drop", async () => ({ status: "failed", error: "No loaded blazes." }));
  const portal = task("enter_nether_portal", async () => {
    bot.game.dimension = "overworld";
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [hunt, portal]);
  const output = await new ActionRunner().run(action, { objective: { kind: "fortress_sortie", rods: 3, return_portal: { x: 4, y: 60, z: 9 } } });
  assert.equal(output.result.status, "partial");
  assert.equal(routeResult(output).blocked, "No loaded blazes.");
  assert.deepEqual(routeResult(output).verified, { rods: 0, target: 3, returned: true, returnPortal: { x: 4, y: 60, z: 9 } });
});

function fortressFrontier(fortress?: FortressEvidence): ExploreFrontierResult {
  return { status: "succeeded", source: { queryIds: ["nearest_frontier"] }, explored: {
    dimension: "the_nether", heading: 90, requestedChunks: 2, expandedChunks: fortress ? 0 : 2, newChunksRecorded: 2,
    start: { x: 4, y: 60, z: 9 }, end: { x: 21, y: 65, z: 9 }, nearestFrontier: null,
    ...(fortress && { fortress }),
  } };
}

test("a fortress search approaches observed brick footing before hunting and returns with the rods", () => {
  const items = [{ name: "blaze_rod", count: 0 }];
  const returnPortal = { x: 4, y: 60, z: 9 };
  const bot = botFixture({ items, dimension: "the_nether", blocks: { "4,60,9": "nether_portal", "22,64,9": "nether_bricks" } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie", search: [{ heading: 90, chunks: 2 }],
    rods: 1, return_portal: returnPortal }));
  const search = route.next();
  assert.equal(search.done, false);
  assert.equal(search.value.action, "explore_frontier");
  assert.deepEqual(search.value.args, { heading: 90, chunks: 2, stop_at_fortress: true });
  const fortress = { kind: "nether_bricks" as const, position: { x: 22, y: 64, z: 9 } };
  const approach = route.next(fortressFrontier(fortress));
  assert.equal(approach.done, false);
  assert.equal(approach.value.action, "navigate");
  assert.deepEqual(approach.value.args, { x: 22, y: 65, z: 9, range: 4, dig: false });
  const hunt = route.next({ status: "succeeded" });
  assert.equal(hunt.done, false);
  assert.equal(hunt.value.action, "collect_mob_drop");
  items[0]!.count = 1;
  const returnStep = route.next({ status: "succeeded" });
  assert.equal(returnStep.done, false);
  assert.equal(returnStep.value.action, "enter_nether_portal");
  bot.game.dimension = "overworld";
  const result = route.next({ status: "succeeded" });
  assert.equal(result.done, true);
  assert.deepEqual(result.value, { blocked: null, verified: { rods: 1, target: 1, returned: true, returnPortal, fortress } });
});

test("a healthy fed bot continues an empty fortress search from where it stopped, but goes home when hurt", () => {
  const returnPortal = { x: 4, y: 60, z: 9 };
  for (const [health, food, stays] of [[20, 16, true], [15, 16, false], [20, 7, false]] as const) {
    const bot = botFixture({ dimension: "the_nether", blocks: { "4,60,9": "nether_portal" }, items: [{ name: "bread", count: food }] });
    bot.health = health;
    const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie", search: [{ heading: 90, chunks: 2 }],
      return_portal: returnPortal }));
    route.next();
    const next = route.next(fortressFrontier());
    if (!stays) {
      assert.equal(next.done, false);
      assert.equal(next.value.action, "enter_nether_portal");
      continue;
    }
    assert.equal(next.done, true);
    assert.match(next.value.blocked ?? "", /stayed here instead of returning/);
    assert.deepEqual(next.value.verified, { rods: 0, target: 15, returned: false, returnPortal });
  }
});

test("a sighted fortress without observed footing is reported in place instead of abandoned", () => {
  const returnPortal = { x: 4, y: 60, z: 9 };
  const bot = botFixture({ dimension: "the_nether", blocks: { "4,60,9": "nether_portal" }, groundY: null, items: [{ name: "bread", count: 16 }] });
  bot.health = 20;
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie", search: [{ heading: 0, chunks: 8 }],
    return_portal: returnPortal }));
  route.next();
  const fortress = { kind: "nether_bricks" as const, position: { x: 172, y: 37, z: -172 } };
  const next = route.next(fortressFrontier(fortress));
  assert.equal(next.done, true);
  assert.match(next.value.blocked ?? "", /without a standable approach.*Travel to the observed fortress/);
  assert.deepEqual(next.value.verified, { rods: 0, target: 15, returned: false, returnPortal, fortress });
});

test("a fortress search without a sighting returns without waiting for blazes in empty territory", () => {
  const returnPortal = { x: 4, y: 60, z: 9 };
  const bot = botFixture({ dimension: "the_nether", blocks: { "4,60,9": "nether_portal" } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie", search: [{ heading: 90, chunks: 2 }],
    return_portal: returnPortal }));
  const search = route.next();
  assert.equal(search.done, false);
  assert.equal(search.value.action, "explore_frontier");
  const returnStep = route.next(fortressFrontier());
  assert.equal(returnStep.done, false);
  assert.equal(returnStep.value.action, "enter_nether_portal");
  bot.game.dimension = "overworld";
  const result = route.next({ status: "succeeded" });
  assert.equal(result.done, true);
  assert.match(result.value.blocked ?? "", /No fortress blocks or blazes observed/);
  assert.deepEqual(result.value.verified, { rods: 0, target: 15, returned: true, returnPortal });
});

test("a Hardcore fortress sortie with eight rods returns immediately", () => {
  const returnPortal = { x: 4, y: 60, z: 9 };
  const bot = botFixture({ items: [{ name: "blaze_rod", count: 8 }], dimension: "the_nether",
    blocks: { "4,60,9": "nether_portal" } });
  bot.game.hardcore = true;
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie",
    approach: [{ x: 40, y: 60, z: 9 }], return_portal: returnPortal }));
  const step = route.next();
  assert.equal(step.done, false);
  assert.equal(step.value.action, "enter_nether_portal");
  bot.game.dimension = "overworld";
  assert.deepEqual(route.next({ status: "succeeded" }).value,
    { blocked: null, verified: { rods: 8, target: 8, returned: true, returnPortal } });
});

test("a stalled hunt is interrupted once and the admitted route takes the portal", async () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "4,60,9": "nether_portal" } });
  const commands: string[] = [];
  const hunt = task("collect_mob_drop", async (_request, { signal }) => {
    commands.push("hunt");
    return awaitAbort(signal);
  });
  const portal = task("enter_nether_portal", async () => {
    commands.push("return");
    bot.game.dimension = "overworld";
    return { status: "succeeded" };
  });
  const action = createRunObjectiveAction(bot, () => [hunt, portal]);
  const objective = action.parse({ objective: { kind: "fortress_sortie", rods: 3, return_portal: { x: 4, y: 60, z: 9 } } });
  assert.equal(objective.kind, "fortress_sortie");
  const signal = new AbortController().signal;
  const hold = setTimeout(() => {}, 200);
  try {
    const output = await action.begin({ ...objective, max_hunt_ms: 10 }, signal, () => {})({ signal });
    assert.equal(output.status, "partial");
    assert.deepEqual(commands, ["hunt", "return"]);
    assert.match(output.objective.blocked ?? "", /reached its 0.01s limit/);
    assert.equal(bot.game.dimension, "overworld");
  } finally { clearTimeout(hold); }
});

test("Stronghold access walks observed footing before activation and refuses a flooded waypoint", async () => {
  const frame = { x: 3, y: 55, z: 1 };
  const access = { x: 2, y: 56, z: 1 };
  for (const wet of [false, true]) {
    const commands: string[] = [];
    const bot = botFixture({ blocks: { "2,55,1": "stone_bricks", ...(wet ? { "2,56,1": "water" } : {}) } });
    const locate = task("locate_stronghold", async ({ phase }) => {
      commands.push(String(phase));
      return { status: "succeeded", phase, searchId: "stronghold", dimension: "overworld", throwIds: ["test"],
        supplies: [], journey: null, estimate: { x: 3, z: 1 },
        confirmation: phase === "locate" ? { block: "end_portal_frame", position: frame } : null };
    });
    const navigate = task("navigate", async args => {
      assert.deepEqual(args, { ...access, range: 0, dig: false, scaffold: false });
      commands.push("navigate");
      return { status: "succeeded" };
    });
    const activate = task("activate_portal", async () => {
      commands.push("activate");
      return { status: "succeeded", dimension: "overworld", target: frame,
        portal: { kind: "end", center: frame, eyesBefore: 0, eyesAfter: 12, portalBefore: 0, portalAfter: 9, activated: true } };
    });
    const action = createRunObjectiveAction(bot, () => [locate, navigate, activate]);
    const output = await new ActionRunner().run(action, { objective: { kind: "stronghold", access: [access], activate: true } });
    assert.equal(output.result.status, wet ? "partial" : "succeeded");
    assert.deepEqual(commands, wet ? ["estimate", "locate"] : ["estimate", "locate", "navigate", "activate"]);
  }
});

test("opted-in Stronghold excavation reaches its observed surface and stairs before asking to activate", async () => {
  const bot = botFixture({ groundY: 63 });
  const frame = { x: 20, y: 20, z: 0 };
  const commands: string[] = [];
  const locate = task("locate_stronghold", async ({ phase }) => ({ status: "succeeded", phase, searchId: "stronghold",
    dimension: "overworld", throwIds: [], supplies: [], journey: null, estimate: { x: 20, z: 0 },
    confirmation: phase === "locate" ? { block: "end_portal_frame", position: frame } : null }));
  const navigate = task("navigate", async args => {
    assert.deepEqual(args, { x: 20, y: 64, z: 0, range: 0, dig: false, scaffold: false });
    commands.push("surface");
    bot.entity.position.set(20.5, 64, 0.5);
    return { status: "succeeded" };
  });
  const stairs = task("stronghold_stairs", async () => {
    commands.push("stairs");
    bot.entity.position.set(20.5, 21, 0.5);
    return { status: "succeeded" };
  });
  const activate = task("activate_portal", async () => {
    commands.push("activate");
    return { status: "failed", error: "Fixture ends at the activation boundary." };
  });
  const action = createRunObjectiveAction(bot, () => [locate, navigate, stairs, activate]);
  const output = await new ActionRunner().run(action, { objective: { kind: "stronghold", activate: true, excavate_access: true } });
  assert.equal(output.result.status, "partial");
  assert.deepEqual(commands, ["surface", "stairs", "activate"]);
});

test("the End objective changes method after a missed arrow, then advances past the blocked crystal", async () => {
  const target = (id: number, x: number) => ({ id, isValid: true, name: "end_crystal", position: new Vec3(x, 65, 0) });
  const first = target(2, 4), second = target(3, 8);
  const bot = botFixture({ dimension: "the_end", entities: { 2: first, 3: second } });
  const requests: [unknown, unknown][] = [];
  const destroy = task("destroy_end_crystal", async ({ entity_id, weapon }) => {
    requests.push([entity_id, weapon]);
    const combat = { attacks: 1, healthBefore: null, healthAfter: null, reason: null };
    if (entity_id === first.id) {
      return { status: "failed", error: "Crystal approach obstructed.",
        combat: { ...combat, outcome: weapon === "auto" ? "shot_missed" : "stopped" } };
    }
    second.isValid = false;
    return { status: "succeeded", combat: { ...combat, outcome: "crystal_destroyed" } };
  });
  const action = createRunObjectiveAction(bot, () => [destroy]);
  const output = await new ActionRunner().run(action, { objective: { kind: "dragon_fight" } });
  assert.equal(output.result.status, "partial");
  assert.deepEqual(requests, [[2, "auto"], [2, "melee"], [3, "auto"]]);
  assert.deepEqual(routeResult(output).verified, { crystalsDestroyed: 1, loadedCrystalsRemaining: 1 });
});

test("no loaded dragon is waited for, then is a blocker and never victory", () => {
  const route = objectiveRoute(botFixture({ dimension: "the_end" }), objectiveSchema.parse({ kind: "dragon_fight" }));
  const wait = route.next();
  assert.ok(!wait.done);
  assert.equal(wait.value.action, "wait_for_dragon_fountain");
  const output = route.next({ status: "failed", error: "The fountain did not load." });
  assert.ok(output.done);
  assert.match(output.value.blocked ?? "", /absence does not verify victory/);
});

test("strict bed objective reports a failed cycle without conventional dragon attacks", () => {
  const dragon = { id: 3, isValid: true, name: "ender_dragon", position: new Vec3(4, 65, 0) };
  const crystal = { id: 4, isValid: true, name: "end_crystal", position: new Vec3(40, 90, 0) };
  const bot = botFixture({ dimension: "the_end", entities: { 3: dragon, 4: crystal }, items: [{ name: "bow", count: 1 }, { name: "arrow", count: 1 }] });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "dragon_fight", bed: { one_cycle: true,
    head: { x: 0, y: 72, z: 1 }, foot: { x: 0, y: 72, z: 2 }, stance: { x: 0, y: 72, z: 3 } } }));
  const stance = route.next();
  assert.ok(!stance.done);
  assert.equal(stance.value.action, "navigate");
  const bed = route.next({ status: "succeeded" });
  assert.ok(!bed.done);
  assert.equal(bed.value.action, "dragon_bed");
  const shot = { status: "partial" as const, error: "The dragon left the original landing window.",
    bed: { state: "observe_explosion", released: true, explosionObserved: true, bedGone: true, dragonDied: false,
      dragonHealthBefore: 200, dragonHealthAfter: 142, minimumPlayerHealth: 20,
      cycle: { complete: false, bedsUsed: 1, healthAtStart: 200, damage: 58,
        shots: [{ before: 200, after: 142, phase: 3, tick: 150 }], closestHeadDistance: 2, lastPhase: 0 } } };
  const output = route.next(shot);
  assert.ok(output.done);
  assert.equal(output.value.blocked, shot.error);
  assert.deepEqual(output.value.verified, { crystalsDestroyed: 0, oneCycle: false, bedsUsed: 1,
    dragonHealthAtStart: 200, bedDamage: 58, dragonDeathObserved: false });
});

test("Hardcore defaults to the bed cycle and can explicitly request conventional combat", () => {
  const crystal = { id: 4, isValid: true, name: "end_crystal", position: new Vec3(40, 90, 0) };
  const bot = botFixture({ dimension: "the_end", entities: { 4: crystal } }, { version: "1.21.4" });
  bot.game.hardcore = true;
  for (const strategy of [undefined, "one_cycle"] as const) {
    const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "dragon_fight", strategy })).next();
    assert.ok(route.done, "insufficient beds block the attempt before attacking the crystal");
    assert.match(route.value.blocked ?? "", /8 beds/);
  }
  for (const hardcore of [true, false]) {
    bot.game.hardcore = hardcore;
    const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "dragon_fight",
      strategy: hardcore ? "conventional" : undefined })).next();
    assert.ok(!route.done);
    assert.equal(route.value.action, "destroy_end_crystal");
  }
});

function pearlBot(items: { name: string; count: number }[] = []) {
  return botFixture({ dimension: "the_nether", items,
    entities: { 42: { id: 42, name: "enderman", isValid: true, position: new Vec3(20, 40, 20) } } });
}

test("a requested pearl search runs before hunting even when an unrelated Enderman is loaded", () => {
  const bot = pearlBot();
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", pearls: 15, attempts: 1,
    search: [{ heading: 90, chunks: 1, biome: "warped_forest" }] }));
  const search = route.next();
  assert.equal(search.done, false);
  assert.equal(search.value.action, "explore_frontier");
  assert.deepEqual(search.value.args, { heading: 90, chunks: 1, biome: "warped_forest", stop_at_fortress: false });
  const hunt = route.next({ status: "succeeded" });
  assert.equal(hunt.done, false);
  assert.equal(hunt.value.action, "hunt_endermen_under_umbrella");
});

test("a failed constrained pearl search never hunts the unrelated loaded Enderman", () => {
  const route = objectiveRoute(pearlBot(), objectiveSchema.parse({ kind: "pearls", pearls: 15, attempts: 1,
    search: [{ heading: 90, chunks: 1, biome: "warped_forest" }] }));
  const search = route.next();
  assert.equal(search.done, false);
  assert.equal(search.value.action, "explore_frontier");
  const result = route.next({ status: "partial", error: "[EXPLORATION_BIOME_NOT_OBSERVED] Biome not reached." });
  assert.equal(result.done, true);
  assert.equal(result.value.blocked, "[EXPLORATION_BIOME_NOT_OBSERVED] Biome not reached.");
  assert.deepEqual(result.value.verified, { pearls: 0, target: 15 });
});

test("pearl attempts advance through searches one at a time and stop when the list is exhausted", () => {
  const bot = pearlBot();
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", attempts: 3,
    search: [{ heading: 90, chunks: 1 }, { heading: 180, chunks: 1 }] }));
  const first = route.next();
  assert.equal(first.done, false);
  assert.equal(first.value.action, "explore_frontier");
  const second = route.next({ status: "failed", error: "First search failed." });
  assert.equal(second.done, false);
  assert.equal(second.value.action, "explore_frontier");
  assert.equal((second.value.args as { heading: number }).heading, 180);
  const hunt = route.next({ status: "succeeded" });
  assert.equal(hunt.done, false);
  assert.equal(hunt.value.action, "hunt_endermen_under_umbrella");
  const result = route.next({ status: "failed", error: "No local target." });
  assert.equal(result.done, true);
  assert.equal(result.value.blocked, "No local target.");
});

test("a pearl objective without searches keeps its local hunt behavior and checks inventory", () => {
  const items = [{ name: "ender_pearl", count: 0 }];
  const route = objectiveRoute(pearlBot(items), objectiveSchema.parse({ kind: "pearls", pearls: 1, attempts: 1 }));
  const hunt = route.next();
  assert.equal(hunt.done, false);
  assert.equal(hunt.value.action, "hunt_endermen_under_umbrella");
  items[0]!.count = 1;
  const result = route.next({ status: "succeeded" });
  assert.equal(result.done, true);
  assert.equal(result.value.blocked, null);
  assert.deepEqual(result.value.verified, { pearls: 1, target: 1 });
});

test("a named spawner is approached and forwarded again before each productive hunt retry", () => {
  const items = [{ name: "blaze_rod", count: 0 }];
  const anchor = { x: 22, y: 64, z: 9 };
  const bot = botFixture({ items, dimension: "the_nether", blocks: { "4,60,9": "nether_portal" } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "fortress_sortie", camp_spawner: anchor,
    rods: 2, return_portal: { x: 4, y: 60, z: 9 } }));
  const firstApproach = route.next();
  assert.equal(firstApproach.done, false);
  assert.equal(firstApproach.value.action, "navigate");
  assert.deepEqual(firstApproach.value.args, { ...anchor, range: 3, dig: false });
  const firstHunt = route.next({ status: "succeeded" });
  assert.equal(firstHunt.done, false);
  assert.deepEqual((firstHunt.value.args as { camp_spawner: unknown }).camp_spawner, anchor);
  items[0]!.count = 1;
  const secondApproach = route.next({ status: "partial", error: "time limit" });
  assert.equal(secondApproach.done, false);
  assert.equal(secondApproach.value.action, "navigate");
  assert.deepEqual(secondApproach.value.args, { ...anchor, range: 3, dig: false });
  const secondHunt = route.next({ status: "succeeded" });
  assert.equal(secondHunt.done, false);
  assert.deepEqual((secondHunt.value.args as { camp_spawner: unknown }).camp_spawner, anchor);
});

test("pearls approaches a supported stance, rechecks moving targets and never digs toward a mob", () => {
  const target = { id: 7, name: "enderman", isValid: true, position: new Vec3(20.5, 64, 0.5) };
  const bot = botFixture({ groundY: 63, position: new Vec3(0.5, 64, 0.5), items: [{ name: "cobblestone", count: 32 }],
    entities: { 7: target } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", pearls: 1, attempts: 1 }));
  for (let i = 0; i < 2; i++) {
    const step = i ? route.next({ status: "succeeded" }) : route.next();
    assert.equal(step.done, false);
    assert.equal(step.value.action, "navigate");
    const point = step.value.args as Vec3;
    assert.deepEqual(point, { x: point.x, y: 64, z: point.z, range: 0, dig: false, scaffold: false, build: false });
    assert.ok(Math.abs(point.x - target.position.x) < 11);
    bot.entity.position.set(point.x + 0.5, point.y, point.z + 0.5);
    target.position.x += 18;
  }
  const end = route.next({ status: "succeeded" });
  assert.equal(end.done, true);
  assert.match(end.value.blocked ?? "", /moved|range/);
});

test("a nearby Enderman behind a wall requires a new sightline before shelter construction", () => {
  const blocks: Record<string, string> = {};
  for (let z = -6; z <= 6; z++) for (let y = 64; y <= 68; y++) blocks[`3,${y},${z}`] = "stone";
  const bot = botFixture({ groundY: 63, blocks, position: new Vec3(0.5, 64, 0.5), items: [{ name: "cobblestone", count: 32 }],
    entities: { 7: { id: 7, name: "enderman", isValid: true, position: new Vec3(9.5, 64, 0.5) } } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", pearls: 1 }));
  const leg = route.next();
  assert.equal(leg.done, false);
  assert.equal(leg.value.action, "navigate");
  assert.ok((leg.value.args as Vec3).x > 3);
});

test("on a steep observed slope the terrain-aware route limits pursuit to one drop with a real inventory check", () => {
  const items = [{ name: "ender_pearl", count: 2 }];
  const bot = botFixture({ items, position: new Vec3(0.5, 64, 0.5), groundY: 57,
    entities: { 4: { id: 4, name: "enderman", isValid: true, position: new Vec3(13.5, 58, 1.5) } } });
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", pearls: 3, terrain_aware: true }));
  const hunt = route.next();
  assert.equal(hunt.done, false);
  assert.equal(hunt.value.action, "collect_mob_drop");
  assert.equal(hunt.value.maximumMs, 45_000);
  assert.deepEqual(hunt.value.args, { mob_name: "enderman", drop_name: "ender_pearl", count: 1 });
  const result = route.next({ status: "succeeded" });
  assert.equal(result.done, true);
  assert.deepEqual(result.value.verified, { pearls: 2, target: 3 });
  assert.ok(result.value.blocked);
});

test("a pearl in inventory cannot turn an interrupted shelter exit into a completed objective", () => {
  const items = [{ name: "ender_pearl", count: 0 }];
  const route = objectiveRoute(pearlBot(items), objectiveSchema.parse({ kind: "pearls", pearls: 1 }));
  route.next();
  items[0]!.count = 1;
  const end = route.next({ status: "partial", error: "Still under the roof." });
  assert.equal(end.done, true);
  assert.equal(end.value.blocked, "Still under the roof.");
  assert.deepEqual(end.value.verified, { pearls: 1, target: 1 });
});

test("an empty but safely finished hunt can use a fresh target without retrying a failed shelter", () => {
  const bot = pearlBot();
  const route = objectiveRoute(bot, objectiveSchema.parse({ kind: "pearls", pearls: 1, attempts: 2 }));
  route.next();
  delete bot.entities[42];
  const pickup = route.next({ status: "succeeded" });
  assert.equal(pickup.done, false);
  assert.equal(pickup.value.action, "pick_up_items");
  bot.entities[52] = { id: 52, name: "enderman", isValid: true, position: bot.entity.position.offset(4, 0, 0) } as typeof bot.entity;
  const fresh = route.next({ status: "failed", error: "No dropped items." });
  assert.equal(fresh.done, false);
  assert.equal(fresh.value.action, "hunt_endermen_under_umbrella");
  const end = route.next({ status: "failed", error: "Shelter blocked" });
  assert.equal(end.done, true);
  assert.equal(end.value.blocked, "Shelter blocked");
});

test("Nether travel restocks bridge blocks before departing and again when a crossing uses them up", () => {
  const items = [{ name: "netherrack", count: 17 }];
  const bot = botFixture({ items });
  bot.game.dimension = "the_nether";
  const route = stockedRoute(bot, objectiveRoute(bot, objectiveSchema.parse({ kind: "journey", waypoints: [{ x: 100, z: 0 }] })));
  const first = route.next();
  assert.equal(first.done, false);
  assert.equal(first.value.action, "collect_block");
  assert.equal(collectBlockInputSchema.parse(first.value.args).block_name, "netherrack");
  items[0]!.count = NETHER_SCAFFOLD_STOCK - 1;
  assert.deepEqual((route.next({ status: "succeeded" }).value as { args: unknown }).args, { block_name: "netherrack", count: 1 });
  items[0]!.count = NETHER_SCAFFOLD_STOCK;
  assert.equal((route.next({ status: "succeeded" }).value as { action: string }).action, "navigate");
  items[0]!.count = 0;
  assert.equal((route.next({ status: "failed", error: "stranded" }).value as { action: string }).action, "collect_block");
  items[0]!.count = NETHER_SCAFFOLD_STOCK;
  assert.equal((route.next({ status: "succeeded" }).value as { action: string }).action, "navigate");
  assert.equal(route.next({ status: "succeeded" }).done, true);
});

test("travel outside the Nether never mines for bridge blocks", () => {
  const bot = botFixture({ items: [] });
  const route = stockedRoute(bot, objectiveRoute(bot, objectiveSchema.parse({ kind: "journey", waypoints: [{ x: 100, z: 0 }] })));
  assert.equal((route.next().value as { action: string }).action, "navigate");
  assert.equal(route.next({ status: "failed", error: "blocked" }).done, true);
});

test("a body stranded on a bridge walks back to solid ground before mining bridge blocks", () => {
  const bot = botFixture({ blocks: { "0,63,0": "netherrack" }, position: { x: 0.5, y: 64, z: 0.5 }, groundY: 0, items: [] });
  bot.game.dimension = "the_nether";
  const route = stockedRoute(bot, objectiveRoute(bot, objectiveSchema.parse({ kind: "journey", waypoints: [{ x: 100, z: 0 }] })),
    () => ({ x: -30, y: 64, z: 0 }));
  const back = route.next().value as { action: string; args: unknown };
  assert.equal(back.action, "navigate");
  assert.deepEqual(back.args, { x: -30, y: 64, z: 0, range: 1 });
  assert.equal((route.next({ status: "succeeded" }).value as { action: string }).action, "collect_block");
});
