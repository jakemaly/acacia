import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import mineflayer, { type Bot } from "mineflayer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { SqlBotData } from "../bot-data/index.js";
import { botFixture, type BotFixtureOptions } from "../test-support/bot.js";
import { parseHostOptions } from "./config.js";
import type { OperatorNotices } from "./operator-notices.js";
import { startRuntimeHost } from "./runtime-host.js";

const source = { kind: "unavailable", reason: "Host lifecycle test" } as const;

async function configuration(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "host-lifetime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = { stdout: [] as string[], stderr: [] as string[] };
  const notices: OperatorNotices = {
    stdout: (line) => output.stdout.push(line),
    stderr: (line) => output.stderr.push(line),
  };
  return { options: { ...parseHostOptions(["--data-root", directory]), listenPort: 0 }, notices, output };
}

function connectedBot(
  t: TestContext,
  fixture: BotFixtureOptions = {},
  startup: (bot: Bot, client: EventEmitter) => void = (bot, client) => {
    client.emit("login", { worldState: { hashedSeed: 1n } });
    bot.emit("spawn");
  },
) {
  const client = Object.assign(new EventEmitter(), { uuid: "host-test", write: () => {} });
  const bot = botFixture(
    fixture,
    {
      _client: client,
      getControlState: () => false,
      clearControlStates: () => {},
      quit: () => bot.emit("end", "Host test closed"),
    },
  );
  Object.assign(bot.world, { getColumn: () => undefined });
  const slots = new Array(46).fill(null);
  for (const [slot, item] of Object.entries(fixture.slots ?? {})) slots[Number(slot)] = item;
  bot.inventory.slots = slots;
  t.mock.method(mineflayer, "createBot", () => {
    queueMicrotask(() => startup(bot, client));
    return bot;
  });
  return bot;
}

function failures(error: unknown): unknown[] {
  return error instanceof SuppressedError ? [...failures(error.suppressed), ...failures(error.error)] : [error];
}

for (const inline of [false, true]) {
  test(`normal host publishes ${inline ? "explicit inline fallback" : "default reference"} output schemas`, async (t) => {
    const { options, notices } = await configuration(t);
    connectedBot(t);
    await using host = await startRuntimeHost(source, {
      ...options,
      outputSchemaReferences: parseHostOptions(inline ? ["--inline-output-schemas"] : []).outputSchemaReferences,
    }, notices);
    const address = host.server.address();
    assert.ok(address && typeof address === "object");
    const client = new Client({ name: "host-schema-contract", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    try {
      await client.connect(transport);
      const catalogue = await client.request({ method: "tools/list" }, ListToolsResultSchema);
      const wait = catalogue.tools.find((tool) => tool.name === "wait_for_action")!.outputSchema!;
      const bytes = Buffer.byteLength(JSON.stringify(wait));
      if (inline) assert.ok(bytes > 800_000, "the fallback must reach every normal-host protocol session");
      else assert.ok(bytes < 200_000, "normal-host sessions must use compact schemas by default");
      await transport.terminateSession();
    } finally {
      await client.close();
    }
  });
}

test("a startup failure after the bot observers are installed still quits the bot and releases them", async (t) => {
  const { options, notices } = await configuration(t);
  const bot = connectedBot(t, {}, (bot) => bot.emit("spawn"));
  const quit = t.mock.method(bot, "quit");
  await assert.rejects(startRuntimeHost(source, options, notices), /spawned before supplying its login packet/);
  assert.equal(quit.mock.callCount(), 1);
  assert.equal(bot._client.listenerCount("registry_data"), 0);
});

test("the top-level modern login Hardcore flag survives entering the End", async (t) => {
  const { options, notices } = await configuration(t);
  const bot = connectedBot(t, {}, (bot, client) => {
    client.emit("login", { isHardcore: true, worldState: { hashedSeed: 1n } });
    bot.emit("spawn");
  });
  await using host = await startRuntimeHost(source, options, notices);
  assert.ok(host.server.listening);
  assert.equal(bot.game.hardcore, true);
  bot.game.hardcore = false;
  bot.game.dimension = "the_end";
  bot.emit("game");
  assert.equal(bot.game.hardcore, true);
});

test("failed HTTP binding releases the runtime and bot and retains combined cleanup failures", async (t) => {
  const { options, notices } = await configuration(t);
  const bot = connectedBot(t);
  await using occupied = createServer();
  await once(occupied.listen(0, "127.0.0.1"), "listening");
  const address = occupied.address();
  assert.ok(address && typeof address === "object");
  const runtimeFailure = new Error("Runtime disposal failed");
  const quitFailure = new Error("Bot quit failed");
  const closeDatabase = SqlBotData.prototype.close;
  const releases: string[] = [];
  t.mock.method(SqlBotData.prototype, "close", function (this: SqlBotData) {
    closeDatabase.call(this);
    releases.push("database");
    throw runtimeFailure;
  });
  t.mock.method(bot, "quit", () => {
    releases.push("bot");
    assert.equal(
      EventEmitter.prototype.listenerCount.call(bot, "path_update"),
      0,
      "The highlighter releases before bot.quit.",
    );
    bot.emit("end", "Host test closed");
    throw quitFailure;
  });
  await assert.rejects(startRuntimeHost(source, { ...options, listenPort: address.port }, notices), (error) => {
    const causes = failures(error);
    assert.ok(causes.some((cause) => cause instanceof Error && "code" in cause && cause.code === "EADDRINUSE"));
    assert.ok(causes.includes(runtimeFailure));
    assert.ok(causes.includes(quitFailure));
    return true;
  });
  assert.deepEqual(releases, ["database", "bot"]);
  assert.equal(bot.listenerCount("physicsTick"), 0);
  assert.equal(bot.listenerCount("error"), 0);
});

test(
  "host disposal drains MCP streams before HTTP, runtime and bot, and concurrent close shares completion",
  { timeout: 10_000 },
  async (t) => {
    const { options, notices, output } = await configuration(t);
    const bot = connectedBot(t);
    const signals = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    await using host = await startRuntimeHost(source, options, notices);
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signals);
    const address = host.server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`;
    const initialize = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "lifetime-test", version: "1" },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    await initialize.text();
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);
    const stream = await fetch(`${url}/mcp`, {
      headers: { accept: "text/event-stream", "mcp-session-id": sessionId },
    });
    assert.equal(stream.status, 200);
    const streamClosed = stream.text();
    const closeDatabase = SqlBotData.prototype.close;
    const releases: string[] = [];
    t.mock.method(SqlBotData.prototype, "close", function (this: SqlBotData) {
      assert.equal(host.server.listening, false);
      closeDatabase.call(this);
      releases.push("database");
    });
    t.mock.method(bot, "quit", () => {
      releases.push("bot");
      assert.equal(bot.listenerCount("physicsTick"), 0);
      bot.emit("end", "Host test closed");
    });
    bot.emit("end", "Connection lost during test");
    assert.equal((await fetch(`${url}/health`)).status, 503);
    assert.equal(host.server.listening, true, "Disconnect keeps HTTP available to report failures.");
    const closed = host.close();
    assert.equal(host.close(), closed);
    await closed;
    await streamClosed;
    assert.deepEqual(releases, ["database", "bot"]);
    assert.equal(
      output.stderr.filter((line) => line.includes("Minecraft connection ended: Connection lost during test")).length,
      1,
      "The operator is told why the runtime stopped serving.",
    );
  },
);

test("health publishes the bot's own slots and the calls an observer cannot otherwise see", async (t) => {
  const { options, notices } = await configuration(t);
  connectedBot(t, {
    items: [{ name: "cobblestone", count: 12, slot: 36 }],
    slots: { 5: { name: "iron_helmet", count: 1 } },
  });
  await using host = await startRuntimeHost(source, options, notices);
  const address = host.server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;

  const health = await (await fetch(`${url}/health`)).json();
  assert.deepEqual(health.minecraft.inventory, [
    { slot: 5, location: "head", name: "iron_helmet", count: 1, held: false, durability: null },
    { slot: 36, location: "hotbar", name: "cobblestone", count: 12, held: true, durability: null },
  ]);
  assert.deepEqual(health.minecraft.recentCalls, []);
});

test("a server kick keeps the raw reason in operator logs and returns only the fixed action failure", async (t) => {
  const { options, notices, output } = await configuration(t);
  const bot = connectedBot(t);
  bot.deactivateItem = () => {};
  await using host = await startRuntimeHost(source, options, notices);
  const address = host.server.address();
  assert.ok(address && typeof address === "object");
  const client = new Client({ name: "disconnect-privacy", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
  try {
    await client.connect(transport);
    const submission = await client.callTool({ name: "collect_mob_drop", arguments: { mob_name: "zombie", drop_name: "rotten_flesh",
      observe_for_ms: 60_000, submission_id: "kick-privacy", rationale: "Wait for loaded quarry", response_format: "json" } });
    const accepted = (submission.structuredContent as { response: { data: { state: string; actionId: string } } }).response.data;
    assert.equal(accepted.state, "accepted");
    const privateReason = "ExampleSpectator sent a private server kick reason";
    bot.emit("kicked", privateReason, true);
    const settled = await client.callTool({ name: "wait_for_action", arguments: { action_id: accepted.actionId, timeout_ms: 1_000,
      rationale: "Retrieve the interrupted action", response_format: "json" } });
    const result = (settled.structuredContent as { response: { data: { output: { result: { error: string } } } } }).response.data.output.result;
    assert.equal(result.error, "[MINECRAFT_DISCONNECTED] Minecraft connection ended.");
    assert.doesNotMatch(JSON.stringify(settled), /ExampleSpectator/);
    assert.equal(output.stderr.filter(line => line.includes(privateReason)).length, 1);
    await transport.terminateSession();
  } finally { await client.close(); }
});
