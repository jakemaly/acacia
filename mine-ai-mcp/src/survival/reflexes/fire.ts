import type { Bot } from "mineflayer";
import type { WorldView } from "../../navigation/index.js";
import { armSignal } from "../../utils/signals.js";
import { advancingLavaAt } from "../../world/lava-flow.js";
import type { ReflexDriver } from "../control/driver.js";
import { isBurning, isInFire, isInLava } from "../perception/body.js";
import { FIRE_ESCAPE_RADIUS, nearbyFireEscape } from "../positioning/fire-escape.js";
import { escapeFire } from "../responses/fire.js";
import { type FireEscapeReason, decideFireResponse, type FireFacts } from "../policy/environment.js";

function overlapsEndPortal(bot: Bot): boolean {
  if (bot.game?.dimension !== "overworld") return false;
  const position = bot.entity.position;
  const feet = position.floored();
  const headY = Math.floor(position.y + (bot.entity.height ?? 1.8));
  for (let y = feet.y; y <= headY; y++) {
    if (bot.blockAt(feet.offset(0, y - feet.y, 0))?.name === "end_portal") return true;
  }
  return false;
}

export function attachFireReflex(bot: Bot, driver: ReflexDriver, world: WorldView): AsyncDisposable {
  let advancing = false;
  const blockUpdate = (before: ReturnType<Bot["blockAt"]>, after: ReturnType<Bot["blockAt"]>) => {
    if (
      after?.name === "lava" &&
      before?.stateId !== after.stateId &&
      advancingLavaAt(bot, bot.entity.position, after.position)
    )
      advancing = true;
  };
  bot.on("blockUpdate", blockUpdate);
  const registration = driver.register({
    name: "fire_reflex",
    sense: () => {
      advancing &&= advancingLavaAt(bot);
      const inLava = isInLava(bot);
      const inFire = isInFire(bot);
      const burning = isBurning(bot);
      if (!advancing && !inLava && !inFire && !burning) return null;
      const reason: FireEscapeReason = advancing ? "advancing_lava" : "contact";
      const facts: FireFacts = {
        reason,
        advancing,
        inLava,
        inFire,
        burning,
        escapeAvailable: nearbyFireEscape(bot, world, reason) !== null,
      };
      return { kind: "observed", danger: facts, evidence: { ...facts } };
    },
    decide: decideFireResponse,
    facts: () => {
      const origin = bot.entity.position.floored();
      return {
        capability: "fire",
        response: "escape_fire",
        scope: `cell:${origin}`,
        permissions: () => null,
        facts: () => {
          const cells: (number | null)[] = [];
          for (let x = -FIRE_ESCAPE_RADIUS; x <= FIRE_ESCAPE_RADIUS; x++)
            for (let z = -FIRE_ESCAPE_RADIUS; z <= FIRE_ESCAPE_RADIUS; z++)
              for (let y = -2; y <= 2; y++) cells.push(bot.blockAt(origin.offset(x, y, z))?.stateId ?? null);
          return {
            cells,
            body: { inLava: isInLava(bot), inFire: isInFire(bot), onGround: bot.entity.onGround },
            blocks: bot.inventory
              .items()
              .filter((item) => bot.registry.blocksByName[item.name])
              .map((item) => ({ name: item.name, count: item.count })),
          };
        },
      };
    },
    act: async (reason, signal) => {
      const healthBefore = bot.health;
      const portalContact = overlapsEndPortal(bot);
      const outcome = await escapeFire(bot, world, signal, reason, portalContact);
      if (outcome === "blocked" && portalContact) {
        const arrival = armSignal(bot, ["game", "forcedMove", "death"],
          () => bot.game.dimension === "the_end" || bot.health <= 0, { context: { signal }, timeoutMs: 250 });
        await arrival.promise;
        signal.throwIfAborted();
      }
      return {
        kind:
          outcome === "died" || bot.health <= 0
            ? ("bot_died" as const)
            : portalContact && bot.game.dimension === "the_end"
              ? ("crossed_portal" as const)
              : outcome === "escaped" ? ("dry_footing" as const) : ("no_escape" as const),
        healthBefore,
        healthAfter: bot.health,
        burning: isBurning(bot),
        inFire: isInFire(bot),
        inLava: isInLava(bot),
        position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
      };
    },
    continuation: (outcome) =>
      (outcome.kind === "dry_footing" || outcome.kind === "crossed_portal")
        ? { kind: "resume" }
        : { kind: "return", reason: "Fire escape did not establish safe footing." },
    failure: (outcome) =>
      outcome.kind === "no_escape" ? { kind: "no_escape", why: "No supported local escape was observed." } : null,
    describe: (outcome) => outcome,
  });
  return {
    async [Symbol.asyncDispose]() {
      bot.off("blockUpdate", blockUpdate);
      await registration[Symbol.asyncDispose]();
    },
  };
}
