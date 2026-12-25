import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { horizontalControlsToward, type WorldView } from "../../navigation/index.js";
import { preferredScaffoldItem } from "../../navigation/mineflayer/movement-policy.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { advancingLavaAt } from "../../world/lava-flow.js";
import { occupiedCell, placeSolidBlockInto } from "../../world/procedures/placement.js";
import { fireContactCells, isBurning, isInFire, isInLava } from "../perception/body.js";
import { extinguishFireAt } from "../positioning/fire-clearance.js";
import {
  clearFireEscape,
  fireEscapeDeparture,
  lavaShore,
  nearbyFireEscape,
} from "../positioning/fire-escape.js";
import type { FireEscapeReason } from "../policy/environment.js";

export type FireEscapeOutcome = "escaped" | "blocked" | "died";

export async function buildLavaEscapeStep(bot: Bot, signal: AbortSignal): Promise<Vec3 | null> {
  const item = preferredScaffoldItem(bot);
  if (!item) return null;
  const origin = bot.entity.position.floored();
  const cells = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)].map((offset) =>
    origin.plus(offset),
  );
  for (const cell of cells) {
    signal.throwIfAborted();
    if (bot.blockAt(cell)?.name !== "lava" || occupiedCell(bot, cell)) continue;
    if (
      ![1, 2].every((dy) => {
        const block = bot.blockAt(cell.offset(0, dy, 0));
        return block && ["air", "cave_air", "void_air"].includes(block.name);
      })
    )
      continue;
    const placed = await placeSolidBlockInto(bot, cell, item, { signal });
    if (placed.kind === "placed") return cell.offset(0.5, 1, 0.5);
  }
  return null;
}

export async function escapeFire(
  bot: Bot,
  world: WorldView,
  signal: AbortSignal,
  reason: FireEscapeReason = "contact",
  crossingPortal = false,
): Promise<FireEscapeOutcome> {
  bot.stopDigging();
  bot.deactivateItem();
  bot.clearControlStates();
  let target = nearbyFireEscape(bot, world, reason);
  let departure = fireEscapeDeparture(bot);
  let best = Infinity;
  let stalled = 0;
  let stepAttemptedFrom = "";
  const steer = (toward: Vec3 | null, jump: boolean) => {
    const controls = toward && horizontalControlsToward(bot.entity, toward, 0.1);
    for (const control of ["forward", "back", "left", "right"] as const)
      bot.setControlState(control, controls?.[control] ?? false);
    bot.setControlState("jump", jump);
  };
  try {
    while (bot.health > 0) {
      signal.throwIfAborted();
      const inLava = isInLava(bot);
      const inFire = isInFire(bot);
      if (
        !inLava &&
        !inFire &&
        !isBurning(bot) &&
        (bot.entity.onGround || Reflect.get(bot.entity, "isInWater")) &&
        (reason === "contact" || !advancingLavaAt(bot))
      )
        return "escaped";
      if (target && !clearFireEscape(bot, world, target, departure)) {
        target = nearbyFireEscape(bot, world, reason);
        departure = fireEscapeDeparture(bot);
        best = Infinity;
      }
      if (!target && inLava) {
        steer(lavaShore(bot, world), true);
        departure = fireEscapeDeparture(bot);
        const cell = bot.entity.position.floored().toString();
        if (cell !== stepAttemptedFrom) {
          stepAttemptedFrom = cell;
          target = await buildLavaEscapeStep(bot, signal);
        }
        if (!target && crossingPortal) return "blocked";
        if (!target) {
          await waitForPhysicsTicks(bot, 1, signal);
          target = nearbyFireEscape(bot, world, reason);
          departure = fireEscapeDeparture(bot);
          best = Infinity;
          stalled = 0;
          continue;
        }
      }
      if (!target && inFire) {
        for (const cell of fireContactCells(bot)) await extinguishFireAt(bot, cell, signal, true);
        if (!isInFire(bot)) continue;
      }
      if (
        !inLava &&
        !inFire &&
        bot.entity.onGround &&
        reason === "contact" &&
        (!target || (bot.blockAt(target)?.name !== "water" && bot.entity.position.distanceTo(target) < 0.4))
      )
        return "escaped";
      if (!target) return "blocked";
      const distance = bot.entity.position.distanceTo(target);
      if (distance < best - 0.05) {
        best = distance;
        stalled = 0;
      } else stalled++;
      if (stalled >= 40) {
        if (!inLava) return "blocked";
        target = null;
        best = Infinity;
        stalled = 0;
        stepAttemptedFrom = "";
        continue;
      }
      steer(target, isInLava(bot) || target.y > bot.entity.position.y + 0.1);
      await waitForPhysicsTicks(bot, 1, signal);
      if (distance < 0.4 && bot.entity.onGround && !Reflect.get(bot.entity, "isInWater")) {
        target = nearbyFireEscape(bot, world, reason);
        departure = fireEscapeDeparture(bot);
        best = Infinity;
      }
    }
    return "died";
  } finally {
    bot.clearControlStates();
  }
}
