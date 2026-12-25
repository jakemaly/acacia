import type { Bot } from "mineflayer";
import { z } from "zod";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { breathBesideFeet } from "../../world/dragon-hazards.js";
import { observedDragonLandingCenter } from "../../world/end-fight.js";
import { actionResultSchema, defineAction } from "../action.js";

export const WAIT_FOR_FOUNTAIN = "wait_for_dragon_fountain";
const breathWaitMs = 45_000;
const inputSchema = z.strictObject({
  breath_clear_at: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
});
const resultSchema = actionResultSchema({
  fountain: z.strictObject({ x: z.number(), y: z.number(), z: z.number() }).nullable(),
});

export function createWaitForFountainSkill(bot: Bot) {
  return defineAction({
    name: WAIT_FOR_FOUNTAIN,
    description: "Wait for the intact, loaded central End fountain and, when given a stance, for dragon breath to leave it.",
    execution: { kind: "resumable_task" },
    inputSchema,
    resultSchema,
    parse: input => inputSchema.parse(input),
    formatResult: result => result.status,
    begin: (request, lifetime, observe) => {
      const stance = request.breath_clear_at;
      const limitMs = stance ? breathWaitMs : 15_000;
      const deadline = AbortSignal.timeout(limitMs);
      let fountain: { x: number; y: number; z: number } | null = null;
      const fail = (error: string) => ({ status: "failed" as const, error, fountain: null });
      observe(() => ({ baseline: null, checkpoint: { phase: "waiting_for_fountain", fountain },
        completion: { kind: "current", observed: fountain !== null, owes: "Observe the intact bedrock fountain in loaded End terrain." } }));
      return async ({ signal = lifetime }) => {
        if (bot.game.dimension.replace(/^minecraft:/, "") !== "the_end") return fail("The bot is not in the End.");
        const waitSignal = AbortSignal.any([signal, deadline]);
        for (let ticks = 0; ticks < limitMs / 50 && !deadline.aborted; ticks += 5) {
          signal.throwIfAborted();
          const position = observedDragonLandingCenter(bot);
          if (position && !(stance && breathBesideFeet(bot, { x: stance.x + 0.5, y: stance.y, z: stance.z + 0.5 }).length)) {
            const { x, y, z } = position;
            fountain = { x, y, z };
            return { status: "succeeded", fountain };
          }
          try { await waitForPhysicsTicks(bot, 5, waitSignal); }
          catch (error) {
            if (!deadline.aborted) throw error;
            signal.throwIfAborted();
            break;
          }
        }
        if (stance && observedDragonLandingCenter(bot)) return fail("Dragon breath still covers the bed stance.");
        return fail("The intact bedrock fountain and rim did not load within 15 seconds.");
      };
    },
  });
}
