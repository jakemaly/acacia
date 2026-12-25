import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  createMovements,
  headOutOfLiquidGoal,
  horizontalControlsToward,
  risingSurface,
  type NavigationRuntime,
} from "../../navigation/index.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { airSupplyTicks } from "../../world/air-supply.js";
import { airSupplyPoints, FULL_AIR_POINTS, isInWater } from "../perception/body.js";
import type { Budgets } from "../state/budgets.js";
import { survivableSubmergedTicks } from "../policy/environment.js";

export const ESCAPE_SEARCH = Object.freeze({ primaryTimeoutMs: 250, failureTimeoutMs: 500, maximumRadius: 16 });

const HORIZONTAL = ["forward", "back", "left", "right"] as const;

export type AirRoute = {
  readonly budgetTicks: number;
  readonly status: "completed" | "stopped";
  readonly reason?: string;
};

function release(bot: Bot): void {
  bot.setControlState("jump", false);
  for (const control of HORIZONTAL) bot.setControlState(control, false);
}

export async function surface(
  bot: Bot,
  navigation: Pick<NavigationRuntime, "navigate" | "world">,
  signal: AbortSignal,
  budgets: Budgets,
  maximumTicks: number,
) {
  let ticks = 0;
  const tick = () => {
    ticks++;
  };
  using budget = budgets.attempt({
    name: "surface.rise",
    scope: "surface",
    unit: "ticks",
    limit: maximumTicks,
    measure: () => ticks,
    exhaustion: "stuck",
  });
  const routes: AirRoute[] = [];
  const read = (x: number, y: number, z: number) => navigation.world.blockAt(x, y, z);
  signal.throwIfAborted();
  bot.on("physicsTick", tick);
  try {
    while (!budget.exhausted) {
      signal.throwIfAborted();
      const air = airSupplyPoints(bot);
      if (air === null || air >= FULL_AIR_POINTS || bot.health <= 0) break;
      const inWater = isInWater(bot);
      const feet = bot.entity.position.floored();
      const column = inWater && risingSurface(read, feet)
        ? new Vec3(feet.x + 0.5, bot.entity.position.y, feet.z + 0.5)
        : null;
      if (column || !inWater) {
        const horizontal = column ? horizontalControlsToward(bot.entity, column, 0.05) : null;
        for (const control of HORIZONTAL) bot.setControlState(control, horizontal?.[control] ?? false);
        bot.setControlState("jump", column !== null);
        await waitForPhysicsTicks(bot, 1, signal);
        continue;
      }
      release(bot);
      const budgetTicks = survivableSubmergedTicks(airSupplyTicks(bot) ?? 0, bot.health);
      const result = await navigation.navigate({
        movements: createMovements(bot, {
          dive: { origin: bot.entity.position.clone(), airTicks: budgetTicks, ascent: "goal" },
          requireHarvestTool: true,
          breakPenalty: 0,
          scaffolding: false,
          allowParkour: false,
        }),
        goal: headOutOfLiquidGoal(),
        signal,
        timeoutMs: Math.max(1, (maximumTicks - ticks) * 50),
        searchLimits: ESCAPE_SEARCH,
      });
      routes.push({ budgetTicks, status: result.status, ...(result.status === "stopped" && { reason: result.reason }) });
      if (result.status !== "completed") break;
      await waitForPhysicsTicks(bot, 1, signal);
    }
  } finally {
    bot.off("physicsTick", tick);
    release(bot);
  }
  const airAfter = airSupplyPoints(bot);
  return {
    kind:
      bot.health <= 0
        ? ("bot_died" as const)
        : airAfter === null
          ? ("air_unknown" as const)
          : airAfter >= FULL_AIR_POINTS
            ? ("air_full" as const)
            : ("stuck" as const),
    routes,
    airAfter,
  };
}
