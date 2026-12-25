import { ExecutionScope } from "../execution/execution-scope.js";
import { Diving } from "./diving.js";
import type { Bot } from "mineflayer";
import { cloudExposure, JUMP_CLEARANCE, readDragonCloudHazards, type DragonCloud } from "../world/dragon-hazards.js";
import { breakBlockInPlace, type BreakBlockInPlace } from "./execution/in-place-break.js";
import { MineflayerBot, installNetherVinePhysics, mineflayerBotSurface } from "./mineflayer/bot.js";
import { createMineflayerMovementPolicy, type MineflayerMovementPolicyOptions } from "./mineflayer/movement-policy.js";
import { MineflayerWorldView } from "./mineflayer/world.js";
import type { Position3, WorldView } from "./world/world.js";
import type { MovementKind } from "./movements/movement.js";
import type { MovementPolicy } from "./movements/policy.js";
import { runNavigation, type Navigate, type NavigationResult } from "./navigate.js";
import { createNavigator } from "./orchestration/navigator.js";
import type { StepFieldProvider } from "./step-field.js";
import type { NavigationEvent, TelemetrySink } from "./telemetry/index.js";
import type { HorizontalSteeringOutcome, HorizontalSteeringRequest } from "./execution/local-steering.js";

export interface NavigationRuntime extends AsyncDisposable {
  diveBackstop?(): number | null;
  readonly world: WorldView;
  readonly navigate: Navigate;
  steer(request: HorizontalSteeringRequest): Promise<HorizontalSteeringOutcome>;
  readonly breakBlockInPlace: BreakBlockInPlace;
  setStepFieldProvider(provider: StepFieldProvider): void;
  readonly active: boolean;
  cancel(reason?: string): void;
  releaseForTakeover(reason: string): void;
  onEvent(listener: (event: NavigationEvent) => void): () => void;
  close(): Promise<void>;
}

export function createMovements(bot: Bot, options?: MineflayerMovementPolicyOptions): MovementPolicy {
  return createMineflayerMovementPolicy(bot, options);
}

const JUMPS: ReadonlySet<MovementKind> = new Set(["step_up", "pillar", "jump", "sprint_jump", "parkour"]);

export function avoidingObservedBreath(movements: MovementPolicy, clouds: readonly DragonCloud[], start: Position3): MovementPolicy {
  const initialExposure = new Map(clouds.map((c) => [c.id, cloudExposure(c, start)]));
  const deeper = (feet: Position3, clearance = 0) =>
    clouds.some((cloud) => cloudExposure(cloud, feet, clearance) > (initialExposure.get(cloud.id) ?? 0));
  return {
    ...movements,
    get scaffold() {
      return movements.scaffold;
    },
    decideStep(x, y, z, view) {
      const base = movements.decideStep(x, y, z, view);
      if (base.kind === "prohibited") return base;
      if (deeper({ x: x + 0.5, y, z: z + 0.5 }))
        return { kind: "prohibited", reason: "Observed dragon breath occupies this step" };
      return base;
    },
    decideMovement(kind, from, to) {
      const base = movements.decideMovement?.(kind, from, to) ?? { kind: "allowed" };
      if (base.kind === "prohibited" || !JUMPS.has(kind)) return base;
      const dx = to.x - from.x, dz = to.z - from.z;
      for (const t of [0, 0.5, 1])
        if (deeper({ x: from.x + 0.5 + dx * t, y: from.y, z: from.z + 0.5 + dz * t }, JUMP_CLEARANCE))
          return { kind: "prohibited", reason: "The jump would rise into observed dragon breath" };
      return base;
    },
  };
}

export function penalizingObservedBreath(movements: MovementPolicy, clouds: readonly DragonCloud[], start: Position3): MovementPolicy {
  const initialExposure = new Map(clouds.map((c) => [c.id, cloudExposure(c, start)]));
  const deeper = (feet: Position3, clearance = 0) =>
    clouds.some((cloud) => cloudExposure(cloud, feet, clearance) > (initialExposure.get(cloud.id) ?? 0));
  return {
    ...movements,
    get scaffold() {
      return movements.scaffold;
    },
    decideStep(x, y, z, view) {
      const base = movements.decideStep(x, y, z, view);
      if (base.kind === "prohibited") return base;
      if (deeper({ x: x + 0.5, y, z: z + 0.5 })) {
        const prior = base.kind === "penalized" ? base.cost : 0;
        return { kind: "penalized", reason: "Observed dragon breath during escape", cost: prior + 25 };
      }
      return base;
    },
  };
}

export function createNavigationRuntime(bot: Bot): NavigationRuntime {
  const world = new MineflayerWorldView(bot);
  const diving = new Diving(bot, world, (state) => telemetry.emit({ kind: "dive", runId: "dive", atMs: Date.now(), state }));
  let selectedTool: ((itemType: number | null) => void) | undefined;
  const surface = mineflayerBotSurface(bot);
  const releaseNetherVinePhysics = installNetherVinePhysics(surface);
  const navigationBot = new MineflayerBot(surface, world, () => diving.owned, () => selectedTool);
  const listeners = new Set<(event: NavigationEvent) => void>();
  const telemetry: TelemetrySink = {
    emit(event) {
      if (event.kind === "route_committed") diving.committed(event.plan);
      for (const listener of [...listeners]) listener(event);
    },
    error(runId, cause) {
      process.stderr.write(
        `[mine-ai-mcp] Navigation run ${runId} failed internally: ${cause instanceof Error ? cause.stack || cause.message : String(cause)}\n`,
      );
    },
  };
  const navigator = createNavigator({ world, bot: navigationBot, telemetry });

  let activeRoute: Promise<NavigationResult> | null = null;
  let activeNavigation: Promise<NavigationResult> | null = null;
  let closed = false;

  const botDied = () => {
    diving.cancel("bot died");
    navigator.terminateActive("bot died");
  };
  bot.on("death", botDied);
  let dimension = bot.game.dimension;
  const botRespawned = () => {
    if (bot.game.dimension === dimension) return;
    diving.cancel("dimension changed");
    dimension = bot.game.dimension;
    navigator.terminateActive(`dimension changed to ${dimension}`);
  };
  bot.on("respawn", botRespawned);
  const botEnded = () => { diving.cancel("connection ended"); navigator.terminateActive("connection ended"); };
  bot.on("end", botEnded);

  const requireOpen = (): void => {
    if (closed) throw new Error("This navigation runtime is closed.");
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    diving.cancel("navigation runtime closed");
    navigator.terminateActive("navigation runtime closed");
    if (activeNavigation) await activeNavigation.catch(() => undefined);
    if (activeRoute) await activeRoute.catch(() => undefined);
    navigationBot.clearOwnedControls();
    bot.removeListener("death", botDied);
    bot.removeListener("respawn", botRespawned);
    bot.removeListener("end", botEnded);
    releaseNetherVinePhysics();
    world.close();
    listeners.clear();
  };

  const navigate: Navigate = async (options) => {
      using execution = new ExecutionScope({ bot: bot.username, operation: "navigation", targetId: null });
      using observations = new DisposableStack();
      const reportProgress = (event: NavigationEvent) => {
        switch (event.kind) {
          case "search_started":
            execution.progress("search", `${event.searchId}: ${event.reason}; goal=${event.goal}`);
            break;
          case "search_slice":
            execution.progress(
              "search",
              `${event.searchId}: visited=${event.visited}, generated=${event.generated}, computeMs=${event.computeMs}`,
            );
            break;
          case "step_started":
            execution.progress("movement", `${event.stepId}: ${event.movement}`);
            break;
          case "step_phase":
            execution.progress("movement", `${event.stepId}: ${event.phase}`);
            break;
        }
      };
      listeners.add(reportProgress);
      observations.defer(() => listeners.delete(reportProgress));
      const startedAt = Date.now();
      for (;;) {
        await execution.checkpoint(options.signal);
        requireOpen();
        const clouds = readDragonCloudHazards(bot);
        const start = bot.entity.position.floored().offset(0.5, 0, 0.5);
        const movements: MovementPolicy =
          clouds.length === 0
            ? options.movements
            : options.allowBreathEscape
              ? penalizingObservedBreath(options.movements, clouds, start)
              : avoidingObservedBreath(options.movements, clouds, start);
        const changed = new AbortController();
        const known = new Map(clouds.map((c) => [c.id, c.radius]));
        const watchClouds = () => {
          const current = readDragonCloudHazards(bot);
          if (current.length !== known.size || current.some((c) => known.get(c.id) !== c.radius))
            changed.abort("Dragon breath geometry changed");
        };
        bot.on("physicsTick", watchClouds);
        const route = execution.run("route", () =>
          runNavigation(navigator, {
            ...options,
            timeoutMs:
              options.timeoutMs === undefined ? undefined : Math.max(0, options.timeoutMs - (Date.now() - startedAt)),
            movements,
            stopSignal: AbortSignal.any([changed.signal, ...(options.stopSignal ? [options.stopSignal] : [])]),
          }),
        );
        activeRoute = route;
        try {
          const result = await route;
          if (
            result.status === "stopped" &&
            result.reason === "Dragon breath geometry changed" &&
            !closed &&
            !options.signal?.aborted &&
            !options.stopSignal?.aborted
          )
            continue;
          return { ...result, elapsedMs: Date.now() - startedAt };
        } finally {
          bot.off("physicsTick", watchClouds);
          if (activeRoute === route) activeRoute = null;
        }
      }
    };
  return {
    world,
    diveBackstop: () => diving.backstop(),
    navigate: async (options) => {
      requireOpen();
      if (activeNavigation) throw new Error("Navigation is busy with another request.");
      selectedTool = options.onToolSelected;
      const pending = diving.run(options, navigate);
      activeNavigation = pending;
      try { return await pending; }
      finally {
        if (activeNavigation === pending) activeNavigation = null;
        selectedTool = undefined;
      }
    },
    steer: (request) => {
      requireOpen();
      return navigationBot.steer(request);
    },
    breakBlockInPlace: async (options) => {
      requireOpen();
      const block = world.blockAt(options.position.x, options.position.y, options.position.z);
      const evaluation = options.movements.evaluateBreak(block, options.position, world);
      const head = bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
      const ticks = options.movements.digTimeEstimator.estimate(block, evaluation.tool, {
        submergedAtEyes: head?.name === "water", onGround: bot.entity.onGround,
        ...navigationBot.observe().player,
      });
      const refused = diving.beforeWork(ticks);
      if (refused !== null) {
        options.signal?.throwIfAborted();
        return { status: "failed", reason: refused };
      }
      const result = await breakBlockInPlace({ world, bot: navigationBot }, options);
      if (result.status === "broken") diving.workCompleted();
      return result;
    },
    setStepFieldProvider: (provider) => navigator.setStepFieldProvider(provider),
    get active() {
      return diving.active || navigator.running;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel(reason = "cancelled") {
      diving.cancel(reason);
      navigator.cancelActive(reason);
    },
    releaseForTakeover(reason) {
      diving.cancel(reason);
      navigator.terminateActive(reason);
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
