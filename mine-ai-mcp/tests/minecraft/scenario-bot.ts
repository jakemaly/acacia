import { once, type EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import mineflayer, { type Bot } from "mineflayer";
import type { NodeClientSession } from "mine-labs/client";
import { BOT_PHYSICS_OPTIONS, loadBotPlugins } from "@aibengineering/mine-ai-mcp";
import { observeScenarioPlayerPreparation } from "./player-preparation.ts";

type PreparationSession = Pick<NodeClientSession, "scenario" | "signal" | "ready" | "arranged" | "log">;

const PREPARATION_REPORT_MS = 10_000;

export async function prepareScenarioBot(bot: Bot, session: PreparationSession): Promise<void> {
  let stage = "spawn and vitals";
  let unmet = (): string[] => [];
  const started = Date.now();
  const report = setInterval(() => {
    const details = unmet();
    session.log(
      `preparation still at ${stage} after ${Math.round((Date.now() - started) / 1000)} s ` +
        `(health ${bot.health}, at ${bot.entity?.position ?? "unknown"})` +
        (details.length > 0 ? `: ${details.join("; ")}` : ""),
    );
  }, PREPARATION_REPORT_MS);
  try {
    bot.physicsEnabled = false;
    try {
      loadBotPlugins(bot);
      await waitForSpawnAndVitals(bot, session.signal);
      stage = "arrangement";
      await waitForArrangement(bot, session, (observed) => (unmet = observed));
      unmet = () => [];
      stage = "starting column";
      await waitForStandingColumn(bot, session.signal);
    } finally {
      bot.physicsEnabled = true;
    }

    stage = "landing";
    await waitForGround(bot, session.signal);
  } finally {
    clearInterval(report);
  }
}

export function createScenarioBot(session: NodeClientSession): Bot {
  const bot = mineflayer.createBot({
    host: session.host,
    port: session.port,
    username: session.username,
    version: session.version,
    auth: "offline",
    ...BOT_PHYSICS_OPTIONS,
    physicsEnabled: false,
  });
  bot.setMaxListeners(40);
  bot.on("error", (error) => session.log(`bot error: ${error.message}`));
  bot.on("chat", (_username, message) => session.chat(message));
  bot.on("messagestr", (message) => session.chat(message));
  session.signal.addEventListener("abort", () => closeScenarioBot(bot), { once: true });
  return bot;
}

async function waitForSpawnAndVitals(bot: Bot, signal: AbortSignal): Promise<void> {
  const events = bot as unknown as EventEmitter;
  const timeout = AbortSignal.timeout(60_000);
  const startup = AbortSignal.any([signal, timeout]);
  try {
    await Promise.all([
      once(events, "spawn", { signal: startup }),
      once(events, "health", { signal: startup }),
    ]);
  } catch (cause) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new Error(`Bot '${bot.username}' did not spawn and receive vitals within 60 seconds.`);
    throw cause;
  }
}

async function waitForArrangement(
  bot: Bot,
  session: PreparationSession,
  exposeUnmet: (unmet: () => string[]) => void,
): Promise<void> {
  const preparation = observeScenarioPlayerPreparation(bot, session.scenario, session.signal);
  try {
    session.ready();
    await session.arranged;
    session.signal.throwIfAborted();
    exposeUnmet(preparation.unmet);
    await preparation.wait();
  } finally {
    preparation.close();
  }
}

async function waitForStandingColumn(bot: Bot, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (bot.blockAt(bot.entity.position) === null) {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new Error(`The starting column at ${bot.entity.position} did not load within 30 seconds.`);
    await delay(50, undefined, { signal });
  }
  signal.throwIfAborted();
}

async function waitForGround(bot: Bot, signal: AbortSignal): Promise<void> {
  const events = bot as unknown as EventEmitter;
  const settleTimeoutTicks = 200;
  const requiredStillTicks = 10;
  let lastY = bot.entity.position.y;
  let stillTicks = 0;
  for (let tick = 0; tick < settleTimeoutTicks; tick++) {
    await once(events, "physicsTick", { signal });
    const landed = bot.entity.onGround && Math.abs(bot.entity.position.y - lastY) < 1e-3;
    stillTicks = landed ? stillTicks + 1 : 0;
    lastY = bot.entity.position.y;
    if (stillTicks >= requiredStillTicks) return;
  }
  throw new Error("The bot did not settle on the ground within 200 physics ticks.");
}

export function closeScenarioBot(bot: Bot): void {
  try {
    bot.quit();
  } catch {
  }
  try {
    bot._client.socket.destroy();
  } catch {
  }
}
