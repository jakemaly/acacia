import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { createMovements, exactBlockGoal, packKey, type NavigationRuntime } from "../../navigation/index.js";
import { isSafeSupport, navigationFeet } from "../../navigation/world/block-geometry.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { asVec3 } from "../../utils/geometry.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { actionResultSchema, defineAction } from "../action.js";

export const STRONGHOLD_STAIRS = "stronghold_stairs";
const cell = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const inputSchema = z.strictObject({ frame: cell });
const resultSchema = actionResultSchema({ descent: z.strictObject({ depth: z.number().int().nonnegative(), position: cell, targetY: z.number() }) });
const directions = [new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(0, 0, -1)];
const maximumDepth = 96;
export const strongholdStairOffset = 8;

function dryTread(navigation: Pick<NavigationRuntime, "world">, destination: Vec3): boolean {
  const { x, y, z } = destination;
  const floor = navigation.world.blockAt(x, y - 1, z);
  if (floor.kind !== "loaded" || !isSafeSupport(floor) || floor.traits.falling || floor.traits.liquid || floor.traits.waterlogged) return false;
  for (let dy = 0; dy <= 3; dy++) {
    const block = navigation.world.blockAt(x, y + dy, z);
    if (block.kind !== "loaded" || block.traits.liquid || block.traits.waterlogged || block.traits.falling || block.traits.damaging) return false;
  }
  return true;
}

export function createStrongholdStairSkill(bot: Bot, navigation: NavigationRuntime) {
  const feet = () => asVec3(navigationFeet(bot.entity.position, bot.entity.onGround));
  return defineAction({
    name: STRONGHOLD_STAIRS,
    description: "Cut a bounded sideways staircase towards the confirmed stronghold depth through loaded dry support.",
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    inputSchema,
    resultSchema,
    parse: input => inputSchema.parse(input),
    formatResult: result => result.status,
    begin: ({ frame }, lifetime, observe) => {
      const start = feet(), targetY = frame.y + 1;
      let heading = 0;
      let treadsReached = 0;
      const descent = () => {
        const { x, y, z } = feet();
        return { depth: Math.max(0, start.y - y), position: { x, y, z }, targetY };
      };
      const fail = (error: string) => ({ status: descent().depth > 0 ? "partial" as const : "failed" as const, error, descent: descent() });
      observe(() => ({ baseline: { ...frame, startY: start.y }, checkpoint: { phase: "descending", ...descent() },
        completion: { kind: "current", observed: bot.entity.onGround && feet().y === targetY,
          owes: "Reach dry, supported footing one block above the portal frame's elevation." } }));
      return async ({ signal = lifetime }) => {
        if (bot.game.dimension !== "overworld") return fail("The confirmed stronghold is in the Overworld.");
        if (start.y < targetY || Math.max(Math.abs(start.x - frame.x), Math.abs(start.z - frame.z)) > strongholdStairOffset)
          return fail("Begin the staircase above and no more than eight horizontal blocks from the confirmed frame.");
        for (;;) {
          signal.throwIfAborted();
          for (let tick = 0; tick < 8 && !bot.entity.onGround; tick++) await waitForPhysicsTicks(bot, 1, signal);
          if (!bot.entity.onGround) return fail("The body did not settle on footing before the next stair.");
          const origin = feet();
          if (origin.y === targetY) return { status: "succeeded", descent: descent() };
          if (origin.y < targetY || start.y - origin.y >= maximumDepth || treadsReached >= maximumDepth)
            return fail("The bounded staircase reached its depth limit. Inspect the confirmed approach before continuing.");
          let blocker = "No adjacent lower tread has loaded dry footing and clearance.";
          for (const directionIndex of [heading, (heading + 1) % 4, (heading + 3) % 4, (heading + 2) % 4]) {
            const target = origin.plus(directions[directionIndex]!).offset(0, -1, 0);
            if (Math.max(Math.abs(target.x - frame.x), Math.abs(target.z - frame.z)) > strongholdStairOffset || !dryTread(navigation, target)) continue;
            const base = createMovements(bot, { maximumDrop: 1, scaffolding: false, allowParkour: false, allowSprinting: false,
              requireHarvestTool: true, protectedCells: new Set([packKey(origin.x, origin.y - 1, origin.z), packKey(target.x, target.y - 1, target.z)]),
              protectedBlockNames: ["obsidian", "bedrock", "spawner", "end_portal_frame", "end_portal"] });
            const route = await navigation.navigate({ goal: exactBlockGoal(target), signal, timeoutMs: 5_000, movements: {
              ...base, maximumBucketDrop: 0, allowSwimming: false,
              decideMovement: (kind, from, to) => kind === "drop" && origin.equals(asVec3(from)) && target.equals(asVec3(to))
                ? { kind: "allowed" } : { kind: "prohibited", reason: "The route keeps only the single observed sideways stair." },
            } });
            signal.throwIfAborted();
            if (route.status === "completed" && feet().equals(target) && bot.entity.onGround) {
              treadsReached++;
              heading = directionIndex;
              break;
            }
            blocker = route.status === "stopped" ? route.reason : "The planned tread did not produce grounded arrival.";
            if (!feet().equals(origin)) return fail(blocker);
          }
          if (feet().equals(origin)) return fail(blocker);
        }
      };
    },
  });
}
