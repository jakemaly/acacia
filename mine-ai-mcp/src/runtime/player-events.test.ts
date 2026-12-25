import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readRecentEvents } from "../actions/read-recent-events/read-recent-events.js";
import { readLastDeath, readNotificationSummary } from "../bot-data/index.js";
import { botFixture } from "../test-support/bot.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { observePlayerEvents } from "./player-events.js";

function playerBot(username = "MineAI"): Bot {
  return botFixture({ username, position: { x: 12.5, y: 64, z: -3.25 } });
}

test("incoming chat and whispers do not enter the agent's event stream", (t) => {
  const bot = playerBot();
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const stop = observePlayerEvents(bot, data, () => undefined);
  t.after(stop);
  bot.emit("chat", "Visitor", "private spectator message", null, {} as never, null);
  bot.emit("whisper", "OtherPlayer", "private whisper", null, {} as never, null);
  assert.deepEqual(readNotificationSummary(data, bot.username), { unreadCount: 0 });
  assert.deepEqual(readRecentEvents(data, bot.username, 50).events, []);
});

test("death requests cancellation once, records one event, and detaches without touching other listeners", (t) => {
  const bot = playerBot("RuntimeBot");
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const cancellations: string[] = [];
  let unrelatedDeaths = 0;
  const unrelatedListener = () => {
    unrelatedDeaths += 1;
  };
  bot.on("death", unrelatedListener);
  const stopObserving = observePlayerEvents(bot, data, (reason) => {
    cancellations.push(reason);
    bot.entity.position.x = 99;
    return { kind: "idle", reason };
  });
  t.after(stopObserving);

  bot.emit("death");

  assert.deepEqual(cancellations, ["RuntimeBot died."]);
  assert.equal(unrelatedDeaths, 1);
  assert.deepEqual(readNotificationSummary(data, bot.username), {
    unreadCount: 1,
    recentPreview: ["The bot died; read recent events for its..."],
    hint: "Use read_recent_events to read and advance through recent events.",
  });
  const page = readRecentEvents(data, bot.username, 50);
  assert.equal(page.events.length, 1);
  assert.deepEqual(page.events[0]?.payload, {
    dimension: "overworld",
    position: { x: 12.5, y: 64, z: -3.25 },
    cause: null,
  });
  assert.deepEqual(readLastDeath(data, bot.username), {
    botId: "RuntimeBot", dimension: "overworld",
    position: { x: 12.5, y: 64, z: -3.25 },
    observedAt: page.events[0]!.observedAt, cause: null,
  });

  stopObserving();
  stopObserving();
  assert.equal(bot.listenerCount("death"), 1);
  bot.emit("death");
  assert.equal(unrelatedDeaths, 2);
  assert.deepEqual(cancellations, ["RuntimeBot died."]);
  assert.equal(readRecentEvents(data, bot.username, 50).events.length, 0);
});

test("native death cancellation and model events do not expose a player named in the server cause", (t) => {
  const bot = playerBot();
  const client = new EventEmitter();
  Object.assign(bot, { _client: client });
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const privateName = "SpectatorFromDeathPacket";
  const causes: string[] = [];
  t.after(observePlayerEvents(bot, data, (reason) => causes.push(reason)));
  client.emit("death_combat_event", { message: { text: `The bot died next to ${privateName}.` } });
  bot.emit("death");

  assert.deepEqual(causes, ["MineAI died."]);
  assert.doesNotMatch(JSON.stringify(readRecentEvents(data, bot.username, 50)), /SpectatorFromDeathPacket/);
  assert.match(readLastDeath(data, bot.username)?.cause ?? "", /SpectatorFromDeathPacket/);
});

test("a respawn into another dimension records one event; a respawn in the same dimension records none", (t) => {
  const bot = playerBot("RuntimeBot");
  const data = temporaryBotData({ botId: bot.username, closeAfter: t });
  const stopObserving = observePlayerEvents(bot, data, () => undefined);

  bot.emit("respawn");
  assert.equal(readRecentEvents(data, bot.username, 50).events.length, 0);

  bot.game.dimension = "the_nether";
  bot.emit("respawn");
  assert.equal(readRecentEvents(data, bot.username, 50).events.length, 0, "respawn still has departure coordinates");
  Object.assign(bot.entity.position, { x: 18.5, y: 56, z: 26.5 });
  bot.emit("forcedMove");
  const events = readRecentEvents(data, bot.username, 50).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "player_dimension_change");
  assert.equal(events[0]?.summary, "RuntimeBot arrived in the_nether from overworld.");
  if (events[0]?.type === "player_dimension_change") {
    assert.deepEqual(events[0].payload, {
      from: "overworld",
      to: "the_nether",
      position: { x: 18.5, y: 56, z: 26.5 },
    });
  }

  stopObserving();
  assert.equal(bot.listenerCount("respawn"), 0);
  assert.equal(bot.listenerCount("forcedMove"), 0);
});
