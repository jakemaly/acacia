import type { Goal } from "../goals/goal.js";
import { exactBlockGoal, itemPickupGoal, nearEntityGoal, nearGoal } from "../goals/index.js";
import type { PlannedStep } from "../movements/movement.js";
import { createMovementPolicy } from "../movements/policy.js";
import { createMovements } from "../runtime.js";
import type { NavigationObservation } from "../world/world.js";
import { createNavigator } from "./navigator.js";
import assert from "node:assert/strict";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";
import { botFixture } from "../../test-support/bot.js";
import {
  countingTelemetry,
  FakeNavigationBot,
  flatWorld,
  observation,
  onEvent,
  settle,
} from "../../test-support/navigation.js";
import { createMovementCatalogue, type MovementCatalogue } from "../movements/catalogue.js";

const walking = () => createMovementPolicy({ allowSprinting: false });
const EARLY_COMMIT = { primaryTimeoutMs: 0, failureTimeoutMs: 1_000 } as const;


test("the service admits one run and settles from observed final state", async () => {
  const world = flatWorld();
  const actuator = new FakeNavigationBot();
  const navigator = createNavigator({ world, bot: actuator, createId: () => "run-1" });
  const admission = navigator.startRun({ goal: exactBlockGoal({ x: 2, y: 63, z: 0 }), policy: createMovementPolicy() });
  assert.equal(admission.kind, "started");
  assert.equal(
    navigator.startRun({ goal: exactBlockGoal({ x: 1, y: 63, z: 0 }), policy: createMovementPolicy() }).kind,
    "busy",
  );
  if (admission.kind !== "started") return;
  const outcome = await admission.handle.outcome;
  assert.equal(outcome.kind, "completed");
  assert.equal(actuator.current.position.x, 2.5);
  assert.equal(navigator.running, false);
  assert.equal(world.listenerCount, 0);
  assert.deepEqual(outcome.evidence.cleanup, { listeners: 0, controls: 0, expectations: 0 });
});

test("a run stops in the words of whoever asked, before it moves, and a timeout reads as a timeout", async () => {
  const far = { goal: exactBlockGoal({ x: 6, y: 63, z: 0 }), policy: createMovementPolicy() };

  const caller = new AbortController();
  caller.abort("the requested quantity is in the inventory");
  const bot = new FakeNavigationBot();
  const byCaller = await settle(createNavigator({ world: flatWorld(), bot }), { ...far, signal: caller.signal });
  assert.equal(byCaller.kind, "stopped");
  if (byCaller.kind === "stopped") assert.equal(byCaller.reason, "the requested quantity is in the inventory");
  assert.equal(bot.current.position.x, 0.5);

  const timeout = AbortSignal.timeout(0);
  await new Promise((resolve) => timeout.addEventListener("abort", resolve, { once: true }));
  const byTimeout = await settle(createNavigator({ world: flatWorld(), bot: new FakeNavigationBot() }), {
    ...far,
    signal: timeout,
  });
  assert.equal(byTimeout.kind, "stopped");
  if (byTimeout.kind === "stopped") assert.equal(byTimeout.reason, "navigation timeout");

  const world = flatWorld();
  const navigator = createNavigator({ world, bot: new FakeNavigationBot() });
  const admission = navigator.startRun(far);
  assert.equal(admission.kind, "started");
  if (admission.kind !== "started") return;
  navigator.cancelActive("operator stop");
  const byOperator = await admission.handle.outcome;
  assert.equal(byOperator.kind, "stopped");
  if (byOperator.kind === "stopped") assert.equal(byOperator.reason, "operator stop");
  assert.equal(navigator.running, false);
  assert.equal(world.listenerCount, 0);
  assert.equal(byOperator.evidence.cleanup.listeners, 0);
});

const BROKEN = [
  {
    name: "a failed control release",
    breakIt: (bot: FakeNavigationBot) => {
      bot.clearOwnedControls = () => {
        throw new Error("control release failed");
      };
    },
    message: "control release failed",
    reports: ["cleanup_completed", "run_settled"],
  },
  {
    name: "a failed world subscription",
    breakIt: (_bot: FakeNavigationBot, world: ReturnType<typeof flatWorld>) => {
      world.subscribe = () => {
        throw new Error("world subscription failed");
      };
    },
    message: "world subscription failed",
  },
  {
    name: "a failed goal and a failed cleanup",
    breakIt: (bot: FakeNavigationBot) => {
      bot.clearOwnedControls = () => {
        throw new Error("control release failed");
      };
    },
    goal: {
      resolve() {
        throw new Error("goal resolution failed");
      },
    } satisfies Goal,
    message: "goal resolution failed; cleanup failed: control release failed",
  },
];

test("a run that cannot set up or clean up reports why, releases the navigator, and admits the next run", async () => {
  for (const row of BROKEN) {
    const world = flatWorld();
    const bot = new FakeNavigationBot();
    const events: string[] = [];
    const navigator = createNavigator({ world, bot, telemetry: onEvent((event) => events.push(event.kind)) });
    const request = { goal: row.goal ?? exactBlockGoal({ x: 0, y: 63, z: 0 }), policy: createMovementPolicy() };
    const pristine = { subscribe: world.subscribe.bind(world), clearOwnedControls: bot.clearOwnedControls };
    row.breakIt(bot, world);

    const outcome = await settle(navigator, request);
    assert.equal(outcome.kind, "failed", row.name);
    if (outcome.kind !== "failed") continue;
    assert.deepEqual(outcome.failure, { kind: "internal_error", message: row.message }, row.name);
    assert.equal(outcome.evidence.cleanup.listeners, 0, row.name);
    assert.equal(world.listenerCount, 0, row.name);
    assert.equal(navigator.running, false, row.name);
    for (const kind of row.reports ?? []) assert.ok(events.includes(kind), `${row.name}: no ${kind}`);

    world.subscribe = pristine.subscribe;
    bot.clearOwnedControls = pristine.clearOwnedControls;
    assert.equal(
      (await settle(navigator, { ...request, goal: exactBlockGoal({ x: 0, y: 63, z: 0 }) })).kind,
      "completed",
      row.name,
    );
  }
});

test("cancelling a stationary search releases its position hold", async () => {
  const bot = new FakeNavigationBot();
  const abort = new AbortController();
  let holding = false;
  bot.holdPosition = () => {
    holding = true;
    return () => {
      holding = false;
    };
  };
  const navigator = createNavigator({
    world: flatWorld(),
    bot,
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") {
        assert.equal(holding, true);
        abort.abort("cancel during calculation");
      }
    }),
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: createMovementPolicy(),
    signal: abort.signal,
  });
  assert.equal(outcome.kind, "stopped");
  assert.equal(holding, false);
});

for (const cancelled of [false, true]) {
  test(`an airborne search retains its hold until landing before ${cancelled ? "cancellation" : "replanning"}`, async () => {
    const bot = new FakeNavigationBot();
    const abort = new AbortController();
    let holding = false;
    let hit = false;
    let landed = false;
    bot.holdPosition = () => {
      holding = true;
      return () => {
        holding = false;
      };
    };
    bot.stabilize = async () => {
      assert.equal(holding, true, "the search must not relinquish steering during knockback");
      bot.current = observation();
      landed = true;
      return { kind: "stable" };
    };
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (!hit && event.kind === "search_started") {
          hit = true;
          bot.current = { ...bot.current, stance: "airborne" };
          if (cancelled) abort.abort("reflex requested body during knockback");
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
      policy: createMovementPolicy(),
      signal: abort.signal,
    });
    assert.equal(outcome.kind, cancelled ? "stopped" : "completed");
    assert.equal(landed, true);
    assert.equal(holding, false);
  });
}

test("an arrival cancelled by observed pickup is stopped rather than an internal error", async () => {
  const abort = new AbortController();
  const errors: unknown[] = [];
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    telemetry: { emit: () => undefined, error: (_runId, cause) => errors.push(cause) },
  });
  const outcome = await settle(navigator, {
    goal: exactBlockGoal({ x: 0, y: 63, z: 0 }),
    policy: createMovementPolicy(),
    signal: abort.signal,
    onArrival: () => {
      abort.abort("the requested quantity is in the inventory");
      abort.signal.throwIfAborted();
      return { kind: "completed" };
    },
  });
  assert.equal(outcome.kind, "stopped");
  assert.deepEqual(errors, []);
});

test("a plan-ahead search that meets the goal leaves the arrival to the route still being walked", async () => {
  const stop = new AbortController();
  let stepping = false;
  const arrivals: string[] = [];
  class RollingDropBot extends FakeNavigationBot {
    constructor() {
      super();
      this.current = movingEntityObservation(-5, 5);
    }
    override async prepareMovement(step: PlannedStep, _token?: unknown, signal?: AbortSignal) {
      stepping = true;
      this.arrive(step.to, movingEntityObservation(step.to.x, step.to.x));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30);
        signal?.addEventListener("abort", () => (clearTimeout(timer), setTimeout(resolve, 30)), { once: true });
      });
      stepping = false;
      return { kind: "completed", arrival: step.to } as const;
    }
  }
  const outcome = await settle(createNavigator({ world: flatWorld(), bot: new RollingDropBot() }), {
    goal: itemPickupGoal({ id: 7 }),
    policy: walking(),
    signal: stop.signal,
    searchLimits: EARLY_COMMIT,
    onArrival: async ({ signal }) => {
      arrivals.push(stepping ? "while walking" : "after the route");
      stop.abort("pickup_observed");
      await new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { kind: "completed" };
    },
  });

  assert.deepEqual(arrivals, ["after the route"]);
  assert.deepEqual({ kind: outcome.kind, reason: outcome.kind === "stopped" && outcome.reason }, {
    kind: "stopped",
    reason: "pickup_observed",
  });
});

test("a plan-ahead search that throws while its segment is walked settles the run as an internal error", async () => {
  class SlowStepBot extends FakeNavigationBot {
    override async prepareMovement(step: PlannedStep) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      this.arrive(step.to);
      return { kind: "completed", arrival: step.to } as const;
    }
  }
  const actuator = new SlowStepBot();
  actuator.current = observation(-5);
  const real = createMovementCatalogue();
  let continuing = false;
  const catalogue: MovementCatalogue = {
    generate(state, context, digContext) {
      if (continuing) throw new Error("continuation catalogue failed");
      return real.generate(state, context, digContext);
    },
  };
  const errors: unknown[] = [];
  const navigator = createNavigator({
    world: flatWorld(),
    bot: actuator,
    catalogue,
    telemetry: {
      emit: (event) => {
        if (event.kind === "search_started") continuing = event.reason === "segment_continuation";
      },
      error: (_runId, cause) => errors.push(cause),
    },
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: walking(),
    searchLimits: EARLY_COMMIT,
  });

  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.equal(outcome.failure.kind, "internal_error");
  assert.equal(errors.length, 1);
  assert.equal(navigator.running, false);
});


test("a non-terminal arrival continues under the same navigation run", async () => {
  const actuator = new FakeNavigationBot();
  let destination = 1;
  let runs = 0;
  const arrivals: string[] = [];
  const goal: Goal = {
    resolve(observed) {
      return exactBlockGoal({ x: destination, y: 63, z: 0 }).resolve(observed);
    },
  };
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "run_started") runs += 1;
    if (event.kind === "goal_arrived") arrivals.push(event.result);
  });
  const navigator = createNavigator({ world: flatWorld(), bot: actuator, createId: () => "continuous-process", telemetry });
  const outcome = await settle(navigator, {
    goal,
    policy: walking(),
    onArrival: () => {
      if (destination === 1) {
        destination = 2;
        return { kind: "continue" };
      }
      return { kind: "completed" };
    },
  });

  assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") return;
  assert.equal(actuator.current.position.x, 2.5);
  assert.equal(runs, 1);
  assert.deepEqual(arrivals, ["continue", "completed"]);
  assert.equal(counts.searches, 2);
  assert.equal(counts.continuations, 1);
  assert.equal(counts.replans, 0);
});

test("immediate arrival continuations let a timer deliver cancellation", async () => {
  const world = flatWorld();
  const navigator = createNavigator({ world, bot: new FakeNavigationBot() });
  const channel = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let arrivals = 0;
  let cancelledAt = 0;
  channel.port2.once("message", () => {
    cancelledAt = arrivals;
    navigator.cancelActive("server observation cancelled the route");
  });
  try {
    const result = await settle(navigator, {
      goal: exactBlockGoal({ x: 0, y: 63, z: 0 }),
      policy: walking(),
      onArrival: () => {
        if (++arrivals === 1) timer = setTimeout(() => channel.port1.postMessage("cancel"), 0);
        return arrivals < 512 ? { kind: "continue" } : { kind: "completed" };
      },
    });
    assert.equal(result.kind, "stopped");
    if (result.kind === "stopped") assert.equal(result.reason, "server observation cancelled the route");
    assert.ok(cancelledAt >= 1 && cancelledAt < 512);
    assert.equal(arrivals, cancelledAt);
    assert.equal(navigator.running, false);
    assert.equal(world.listenerCount, 0);
  } finally {
    clearTimeout(timer);
    channel.port1.close();
    channel.port2.close();
  }
});

test("a calculation failure can revise a process goal under the same navigation run", async () => {
  let destination = 5;
  let runs = 0;
  const failures: string[] = [];
  const goal: Goal = {
    resolve(observed) {
      return exactBlockGoal({ x: destination, y: 63, z: 0 }).resolve(observed);
    },
  };
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "run_started") runs += 1;
    if (event.kind === "calculation_failed") failures.push(event.result);
  });
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    createId: () => "continuous-failure",
    telemetry,
  });
  const outcome = await settle(navigator, {
    goal,
    policy: walking(),
    searchLimits: { primaryTimeoutMs: 0, failureTimeoutMs: 0 },
    onCalculationFailure: () => {
      destination = 0;
      return { kind: "continue" };
    },
  });

  assert.equal(outcome.kind, "completed");
  assert.equal(runs, 1);
  assert.deepEqual(failures, ["continue"]);
  assert.equal(counts.searches, 1);
});

test("the next segment is searched for while the current one is being walked", async () => {
  const actuator = new FakeNavigationBot();
  actuator.current = observation(-5);
  const order: string[] = [];
  let holding = false;
  actuator.holdPosition = () => {
    assert.equal(holding, false);
    holding = true;
    return () => {
      holding = false;
    };
  };
  const navigator = createNavigator({
    world: flatWorld(),
    bot: actuator,
    createId: () => "plan-ahead",
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") {
        assert.equal(holding, event.reason !== "segment_continuation");
        order.push(`search:${event.reason}`);
      }
      if (event.kind === "route_committed") {
        assert.equal(holding, false, "stationary controls must release before execution");
        order.push("committed");
      }
      if (event.kind === "step_completed") order.push("step");
    }),
  });
  await settle(navigator, { goal: nearGoal({ x: 5, y: 63, z: 0 }, 0), policy: walking(), searchLimits: EARLY_COMMIT });
  assert.equal(holding, false);

  const overlapped = order.some(
    (entry, index) => entry.startsWith("search:") && (order[index + 1] ?? "").startsWith("search:"),
  );
  assert.ok(overlapped, `expected a continuation to start before its segment finished: ${order.join(", ")}`);
});

class OvershootingBot extends FakeNavigationBot {
  first = true;
  constructor(readonly overshoot = 1) {
    super();
  }
  override async prepareMovement(step: PlannedStep) {
    const arrival = this.first ? { ...step.to, x: step.to.x + this.overshoot } : step.to;
    this.first = false;
    this.arrive(arrival);
    return { kind: "completed", arrival } as const;
  }
}

test("a continuation the bot did not arrive at is stopped, not waited for", async () => {
  const actuator = new OvershootingBot(2);
  actuator.current = observation(-5);
  const real = createMovementCatalogue();
  let slow = false;
  const catalogue: MovementCatalogue = {
    generate(state, context, digContext) {
      if (slow) {
        const until = performance.now() + 20;
        while (performance.now() < until) {
        }
      }
      return real.generate(state, context, digContext);
    },
  };
  let continuationId: string | null = null;
  let continuationSlices = 0;
  const abandoned: string[] = [];
  const navigator = createNavigator({
    world: flatWorld(),
    bot: actuator,
    catalogue,
    createId: () => "abandoned",
    telemetry: onEvent((event) => {
      if (event.kind === "search_started") {
        if (event.reason === "segment_continuation" && continuationId === null) continuationId = event.searchId;
        slow = event.searchId === continuationId;
      }
      if (event.kind === "search_slice" && event.searchId === continuationId) continuationSlices += 1;
      if (event.kind === "continuation_abandoned") abandoned.push(event.observation);
    }),
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: walking(),
    searchLimits: EARLY_COMMIT,
    continuationSearchLimits: { primaryTimeoutMs: 60_000, failureTimeoutMs: 60_000 },
  });

  assert.equal(outcome.kind, "completed");
  assert.notEqual(continuationId, null, "expected a continuation to have started");
  assert.equal(abandoned.length, 1, "the abandoned plan-ahead result is reported once, with why");
  assert.ok(
    continuationSlices <= 3,
    `expected the abandoned continuation to stop within a slice, but it ran ${continuationSlices} slices`,
  );
});

test("a failed plan-ahead search recalculates inline from the reached endpoint", async () => {
  const actuator = new FakeNavigationBot();
  actuator.current = observation(-5);
  const { counts, telemetry } = countingTelemetry();
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: actuator, createId: () => "continuation-budget", telemetry }),
    {
      goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
      policy: walking(),
      searchLimits: EARLY_COMMIT,
      continuationSearchLimits: { primaryTimeoutMs: 0, failureTimeoutMs: 0 },
    },
  );

  assert.equal(outcome.kind, "completed");
  assert.ok(counts.continuations >= 1);
  assert.ok(counts.replans >= 1);
});


function movingEntityObservation(playerX: number, targetX: number): NavigationObservation {
  return {
    ...observation(playerX),
    entities: new Map([[7, { id: 7, position: { x: targetX + 0.5, y: 63, z: 0.5 }, width: 0.25, height: 0.25 }]]),
  };
}

class MovingEntityBot extends FakeNavigationBot {
  targetX = 5;
  moveAfterFirstStep = false;
  moved = false;

  constructor() {
    super();
    this.current = movingEntityObservation(0, this.targetX);
  }

  moveTargetTo(targetX: number) {
    this.targetX = targetX;
    this.current = movingEntityObservation(this.current.position.x - 0.5, targetX);
  }

  removeTarget() {
    this.current = observation(this.current.position.x - 0.5);
  }

  override async prepareMovement(step: PlannedStep) {
    this.current = movingEntityObservation(step.to.x, this.targetX);
    if (this.moveAfterFirstStep && !this.moved) {
      this.moved = true;
      this.moveTargetTo(4);
    }
    this.arrive(step.to, this.current);
    return { kind: "completed", arrival: step.to } as const;
  }
}

const PLANNING_REVISIONS = [
  { change: "moves nearby", target: 4, searchLimits: undefined, expect: { kind: "completed", slices: null, x: null } },
  {
    change: "moves onto the bot",
    target: 0,
    searchLimits: { failureTimeoutMs: 0 },
    expect: { kind: "completed", slices: 1, x: 0.5 },
  },
  {
    change: "disappears",
    target: null,
    searchLimits: { failureTimeoutMs: 0 },
    expect: { kind: "failed", slices: 1, x: null },
  },
] as const;

test("a goal revised during planning keeps a route whose terminal state still satisfies it, or ends the run if it is gone", async () => {
  for (const row of PLANNING_REVISIONS) {
    const actuator = new MovingEntityBot();
    let revised = false;
    const { counts, telemetry } = countingTelemetry((event) => {
      if (revised || event.kind !== "search_slice") return;
      revised = true;
      if (row.target === null) actuator.removeTarget();
      else actuator.moveTargetTo(row.target);
    });
    const navigator = createNavigator({ world: flatWorld(), bot: actuator, telemetry });
    const outcome = await settle(navigator, {
      goal: nearEntityGoal({ id: 7 }, 2),
      policy: walking(),
      searchLimits: row.searchLimits,
    });
    assert.equal(outcome.kind, row.expect.kind, row.change);
    assert.equal(revised, true, row.change);
    assert.equal(counts.searches, 1, row.change);
    assert.equal(counts.replans, 0, row.change);
    if (row.expect.slices !== null) assert.equal(counts.slices, row.expect.slices, row.change);
    if (row.expect.x !== null) assert.equal(actuator.current.position.x, row.expect.x, row.change);
    if (outcome.kind === "failed") assert.equal(outcome.failure.kind, "invalid_goal", row.change);
  }
});

test("a target oscillating between two cells is not mistaken for a repeated search", async () => {
  const actuator = new MovingEntityBot();
  let flips = 0;
  const navigator = createNavigator({
    world: flatWorld(),
    bot: actuator,
    createId: () => "oscillating-goal",
    now: () => 0,
    telemetry: onEvent((event) => {
      if (event.kind !== "search_slice" || flips >= 4) return;
      flips += 1;
      actuator.moveTargetTo(flips % 2 === 1 ? -5 : 5);
    }),
  });
  const outcome = await settle(navigator, {
    goal: itemPickupGoal({ id: 7 }),
    policy: walking(),
  });
  assert.equal(flips, 4);
  assert.equal(outcome.kind, "completed");
});

test("a goal revised during execution keeps a route whose terminal state still satisfies it", async () => {
  const actuator = new MovingEntityBot();
  actuator.moveAfterFirstStep = true;
  const { counts, telemetry } = countingTelemetry();
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: actuator, createId: () => "execution-revision", telemetry }),
    {
      goal: nearEntityGoal({ id: 7 }, 2),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "completed");
  assert.equal(actuator.moved, true);
  assert.equal(counts.searches, 1);
  assert.equal(counts.replans, 0);
});

test("a revised goal retains a partial route that never promised to reach the old goal", async () => {
  const actuator = new FakeNavigationBot();
  actuator.current = observation(-5);
  const destination = exactBlockGoal({ x: 5, y: 63, z: 0 });
  let revised = false;
  let partialRouteObserved = false;
  const goal: Goal = {
    resolve(observed) {
      const snapshot = destination.resolve(observed);
      return snapshot.kind === "invalid"
        ? snapshot
        : { ...snapshot, revision: revised ? "same-target:latest" : "same-target:planned" };
    },
  };
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "route_committed" && !event.plan.complete) partialRouteObserved = true;
    if (event.kind === "step_completed") revised = true;
  });
  const navigator = createNavigator({ world: flatWorld(), bot: actuator, createId: () => "partial-goal-revision", telemetry });
  const outcome = await settle(navigator, { goal, policy: walking(), searchLimits: EARLY_COMMIT });

  assert.equal(outcome.kind, "completed");
  assert.equal(partialRouteObserved, true);
  assert.equal(revised, true);
  assert.equal(counts.replans, 0);
  assert.equal(actuator.current.position.x, 5.5);
});

test("a discovered target replaces a partial exploration route that now leads away", async () => {
  const world = flatWorld();
  for (let x = 6; x <= 30; x += 1)
    for (let z = -5; z <= 5; z += 1) {
      world.load({ x, y: 62, z }, { stateId: 1 });
      for (let y = 63; y <= 65; y += 1) world.load({ x, y, z }, { stateId: 0 });
    }
  const actuator = new FakeNavigationBot();
  const destination = exactBlockGoal({ x: -3, y: 63, z: 0 });
  let discovered = false;
  let firstEndpoint = 0;
  let furthestX = 0;
  const goal: Goal = {
    resolve(observed) {
      return discovered
        ? destination.resolve(observed)
        : { kind: "active", revision: "exploring-east", isSatisfied: () => false, heuristic: (node) => -node.feet.x };
    },
  };
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "route_committed" && !discovered) firstEndpoint = event.plan.end.x;
    if (event.kind === "step_completed") {
      discovered = true;
      furthestX = Math.max(furthestX, actuator.current.position.x);
    }
  });
  const navigator = createNavigator({ world, bot: actuator, telemetry });
  const outcome = await settle(navigator, { goal, policy: walking(), searchLimits: EARLY_COMMIT });
  assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
  assert.ok(firstEndpoint > 1, "the original partial route contains more than the discovery step");
  assert.ok(furthestX < firstEndpoint, "replan before walking to the obsolete exploration endpoint");
  assert.equal(counts.replans, 1);
  assert.equal(actuator.current.position.x, -2.5);
});


test("a movement failure that reaches a new checkpoint stabilizes through a replacement search", async () => {
  class RecoveringBot extends FakeNavigationBot {
    failedOnce = false;
    override async prepareMovement(step: PlannedStep) {
      this.arrive(step.to);
      if (!this.failedOnce) {
        this.failedOnce = true;
        return {
          kind: "failed",
          observation: "The first movement stopped at its planned cell without settling.",
        } as const;
      }
      return { kind: "completed", arrival: step.to } as const;
    }
  }
  const { counts, telemetry } = countingTelemetry();
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new RecoveringBot(), createId: () => "recovering-run", telemetry }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "completed");
  assert.equal(counts.searches, 2);
  assert.equal(counts.replans, 1);
  assert.equal(counts.steps, 3);
});

test("an observed overshoot skips the movement-only edge it already completed", async () => {
  const { counts, telemetry } = countingTelemetry();
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new OvershootingBot(), createId: () => "overshoot-run", telemetry }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "completed");
  assert.equal(counts.searches, 1);
  assert.equal(counts.replans, 0);
  assert.equal(counts.steps, 2);
});

test("a calculation that fails after a movement failure reports what it was replanning around", async () => {
  let sealed = false;
  const observation_ = "The route planned to break with iron_pickaxe, which is not in the inventory.";
  class ToollessBot extends FakeNavigationBot {
    override async prepareMovement(step: PlannedStep) {
      this.arrive(step.to);
      sealed = true;
      return { kind: "failed", observation: observation_ } as const;
    }
  }
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new ToollessBot(), createId: () => "replan-after-failure" }),
    {
      goal: exactBlockGoal({ x: 3, y: 63, z: 0 }),
      policy: createMovementPolicy({
        allowSprinting: false,
        decideStep: () =>
          sealed ? { kind: "prohibited", reason: "sealed in after the failure" } : { kind: "allowed" },
      }),
    },
  );
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_path");
  if (outcome.failure.kind !== "no_path") return;
  assert.equal(outcome.failure.after?.observation, observation_);
});

test("each search plans with the scaffold the policy offers when that search starts", async () => {
  const world = flatWorld();
  for (const x of [1, 2, 3, 4])
    for (let z = -5; z <= 5; z += 1) for (const y of [59, 60, 61, 62]) world.load({ x, y, z }, { stateId: 0 });
  const bot = new FakeNavigationBot();
  bot.current = { ...observation(), inventory: new Map([[2, 4]]) };
  let offered: { itemType: number; stateId: number } | null = null;
  const policy = Object.freeze({
    ...createMovementPolicy({ allowSprinting: false, allowParkour: false }),
    get scaffold() {
      return offered;
    },
  });
  const plans: (readonly PlannedStep[])[] = [];
  const navigator = createNavigator({
    world,
    bot,
    createId: () => "live-scaffold",
    telemetry: onEvent((event) => {
      if (event.kind === "route_committed") plans.push(event.plan.steps);
    }),
  });
  offered = { itemType: 2, stateId: 1 };
  await settle(navigator, { goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
  const placements =
    plans[0]?.flatMap((step) => step.operations.filter((operation) => operation.kind === "place")) ?? [];
  assert.equal(placements.length, 4);
  for (const operation of placements) if (operation.kind === "place") assert.equal(operation.placement.itemType, 2);
});

test("a run pushed back to where it began reports no progress after three routes", async () => {
  let executed = 0;
  class PushedBackBot extends FakeNavigationBot {
    override async prepareMovement(step: PlannedStep) {
      executed += 1;
      this.arrive({ x: 0, y: 63, z: 0 }, { ...observation(0, 63, 0), resourceRevision: `pushed:${executed}` });
      return { kind: "completed", arrival: { x: 0, y: 63, z: 0 } } as const;
    }
  }
  const outcome = await settle(
    createNavigator({ world: flatWorld(), bot: new PushedBackBot(), createId: () => "pushed-back" }),
    {
      goal: exactBlockGoal({ x: 1, y: 63, z: 0 }),
      policy: walking(),
    },
  );
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_progress");
  if (outcome.failure.kind !== "no_progress") return;
  assert.equal(outcome.failure.reason, "repeated_execution_checkpoint");
  assert.match(outcome.failure.observation, /3 executed routes in a row/);
  assert.equal(executed, 3);
});

test("lava arriving beside a committed route replans it before the bot walks past", async () => {
  const lavaState = botFixture().registry.blocksByName.lava!.minStateId;
  const walk = async (level: number) => {
    const world = flatWorld();
    const classified: string[] = [];
    const reasons: string[] = [];
    class LandingBot extends FakeNavigationBot {
      landed = false;
      override async prepareMovement(step: PlannedStep) {
        if (!this.landed) {
          this.landed = true;
          world.load(
            { x: -2, y: 63, z: 1 },
            { stateId: lavaState + level, collisionShapes: [], traits: { empty: true, liquid: "lava", damaging: true } },
          );
        }
        return super.prepareMovement(step);
      }
    }
    const bot = new LandingBot();
    bot.current = observation(-5);
    const navigator = createNavigator({
      world,
      bot,
      telemetry: onEvent((event) => {
        if (event.kind === "search_started") reasons.push(event.reason);
        if (event.kind === "world_change") classified.push(event.classification);
      }),
    });
    const policy = createMovements(botFixture(), { allowDigging: false, scaffolding: false, allowSprinting: false });
    const outcome = await settle(navigator, { goal: exactBlockGoal({ x: 5, y: 63, z: 0 }), policy });
    assert.equal(outcome.kind, "completed");
    return { classified, replanned: reasons.includes("world_changed") };
  };
  assert.deepEqual(await walk(8), { classified: ["invalidating"], replanned: true }, "a falling column landed");
  assert.deepEqual(await walk(6), { classified: ["irrelevant"], replanned: false }, "spent lava");
});

test("repeated start invalidation settles as planning_stalled and releases the navigation owner", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const bot = new FakeNavigationBot();
  bot.current = { ...bot.current, position: { ...bot.current.position, x: 0.99 } };
  const world = flatWorld();
  let retries = 0;
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "search_started") {
      now += 4_000;
      if (event.reason === "start_changed") retries++;
    }
    if (event.kind === "search_slice")
      bot.current = { ...bot.current, position: { ...bot.current.position, x: bot.current.position.x < 1 ? 1.01 : 0.99 } };
  });
  const navigator = createNavigator({ world, bot, telemetry });
  const outcome = await settle(navigator, { goal: exactBlockGoal({ x: 6, y: 63, z: 0 }), policy: walking() });
  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed" || outcome.failure.kind !== "no_progress") assert.fail(JSON.stringify(outcome));
  assert.equal(outcome.failure.reason, "planning_stalled");
  assert.ok(retries >= 3, `only ${retries} searches restarted for a changed start`);
  assert.equal(counts.routes, 0);
  assert.equal(navigator.running, false);
  assert.equal(world.listenerCount, 0);
  assert.deepEqual(outcome.evidence.cleanup, { listeners: 0, controls: 0, expectations: 0 });
});

test("a timed-out calculation carries its actual search statistics to the caller", async () => {
  const result = await settle(createNavigator({ world: flatWorld(), bot: new FakeNavigationBot() }), {
    goal: exactBlockGoal({ x: 100, y: 63, z: 0 }),
    policy: createMovementPolicy(),
    searchLimits: { failureTimeoutMs: 0 },
  });
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.equal(result.failure.kind, "search_limit");
  if (result.failure.kind !== "search_limit") return;
  assert.equal(result.failure.search.visited, 1);
  assert.equal(result.failure.search.generated, 1);
  assert.equal(result.failure.search.slices, 1);
  assert.ok(result.failure.search.computeMs >= 0);
});


test("each search freezes one step field snapshot, and a request may opt out of the field altogether", async () => {
  const buckets: Array<Set<string>> = [];
  let snapshots = 0;
  const { counts, telemetry } = countingTelemetry((event) => {
    if (event.kind === "search_started") buckets.push(new Set());
  });
  const navigator = createNavigator({ world: flatWorld(), bot: new FakeNavigationBot(), createId: () => "field-freeze", telemetry });
  navigator.setStepFieldProvider(() => {
    snapshots += 1;
    const fingerprint = `snapshot-${snapshots}`;
    return {
      costAt: () => {
        buckets.at(-1)?.add(fingerprint);
        return 0;
      },
      fingerprint,
    };
  });
  const outcome = await settle(navigator, {
    goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
    policy: walking(),
    searchLimits: EARLY_COMMIT,
  });
  assert.equal(outcome.kind, "completed");
  if (outcome.kind !== "completed") return;
  assert.ok(counts.searches > 1, `expected several searches, saw ${counts.searches}`);
  assert.equal(snapshots, counts.searches);
  for (const [index, used] of buckets.entries()) {
    assert.ok(used.size <= 1, `search ${index} read ${used.size} snapshots: ${[...used].join(", ")}`);
  }

  const asked = snapshots;
  await settle(navigator, { goal: nearGoal({ x: 3, y: 63, z: 0 }, 0), policy: walking(), stepField: null });
  assert.equal(snapshots, asked);
});

test("the step field's fingerprint is part of a search's identity", async () => {
  const navigator = createNavigator({
    world: flatWorld(),
    bot: new FakeNavigationBot(),
    createId: () => "field-identity",
  });
  navigator.setStepFieldProvider(() => ({ costAt: () => 0, fingerprint: "zombie@2,63,0" }));
  const outcome = await settle(navigator, {
    goal: exactBlockGoal({ x: 20, y: 63, z: 0 }),
    policy: walking(),
    onCalculationFailure: () => ({ kind: "continue" }),
  });

  assert.equal(outcome.kind, "failed");
  if (outcome.kind !== "failed") return;
  assert.equal(outcome.failure.kind, "no_progress");
  if (outcome.failure.kind !== "no_progress") return;
  assert.equal(outcome.failure.reason, "repeated_search");
  assert.match(outcome.failure.observation, /\|field:zombie@2,63,0$/);
});


for (const displacement of ["airborne", "different_cell", "within_cell"] as const) {
  test(`stationary search revalidates its start after ${displacement} motion`, async () => {
    const bot = new FakeNavigationBot();
    let searches = 0;
    let stabilized = 0;
    const starts: number[] = [];
    bot.stabilize = async () => {
      stabilized++;
      bot.current = observation();
      return { kind: "stable" };
    };
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (event.kind === "search_started" && ++searches === 1) {
          bot.current =
            displacement === "airborne"
              ? { ...observation(), stance: "airborne" }
              : displacement === "different_cell"
                ? observation(1)
                : { ...observation(), position: { x: 0.8, y: 63, z: 0.5 } };
        }
        if (event.kind === "route_committed") {
          assert.notEqual(bot.current.stance, "airborne");
          assert.equal(event.plan.start.x, Math.floor(bot.current.position.x));
          starts.push(event.plan.start.x);
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 4, y: 63, z: 0 }, 0),
      policy: createMovementPolicy(),
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(stabilized, displacement === "airborne" ? 1 : 0);
    assert.equal(searches, displacement === "within_cell" ? 1 : 2);
    assert.deepEqual(starts, [displacement === "different_cell" ? 1 : 0]);
  });
}

for (const displacement of ["airborne", "different_cell"] as const) {
  test(`a continuation rechecks ${displacement} after waiting for its search`, async () => {
    const bot = new FakeNavigationBot();
    bot.current = observation(-5);
    bot.stabilize = async () => {
      bot.current = { ...bot.current, stance: "supported" };
      return { kind: "stable" };
    };
    let continuation: string | null = null;
    let displaced = false;
    const navigator = createNavigator({
      world: flatWorld(),
      bot,
      telemetry: onEvent((event) => {
        if (event.kind === "search_started" && event.reason === "segment_continuation" && !continuation)
          continuation = event.searchId;
        if (event.kind === "search_slice" && event.searchId === continuation && !displaced) {
          displaced = true;
          bot.current =
            displacement === "airborne"
              ? { ...bot.current, stance: "airborne" }
              : observation(Math.floor(bot.current.position.x) + 1);
        }
        if (event.kind === "route_committed") {
          assert.notEqual(bot.current.stance, "airborne");
          assert.equal(
            event.plan.start.x,
            Math.floor(bot.current.position.x),
            "committed start must still match after waiting",
          );
        }
      }),
    });
    const outcome = await settle(navigator, {
      goal: nearGoal({ x: 5, y: 63, z: 0 }, 0),
      policy: walking(),
      searchLimits: EARLY_COMMIT,
    });
    assert.equal(outcome.kind, "completed");
    assert.equal(displaced, true);
  });
}
