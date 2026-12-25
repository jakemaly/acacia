import { runNodeClient } from "mine-labs/client";
import { closeScenarioBot, createScenarioBot, prepareScenarioBot } from "../../tests/minecraft/scenario-bot.ts";
import { captureActionEvidence } from "./capture.ts";

await runNodeClient(async (session) => {
  const bot = createScenarioBot(session);
  try {
    await prepareScenarioBot(bot, session);
    session.prepared();
    await session.start;
    session.signal.throwIfAborted();
    const completion = await captureActionEvidence({
      bot,
      scenario: session.scenario,
      signal: session.signal,
      log: session.log,
    });
    session.signal.throwIfAborted();
    session.finish(completion);
  } catch (cause) {
    closeScenarioBot(bot);
    if (!session.signal.aborted) throw cause;
  }
});
