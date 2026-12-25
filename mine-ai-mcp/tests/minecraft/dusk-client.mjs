import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMinecraftRuntime, createMinecraftMcpServer } from '@aibengineering/mine-ai-mcp';
import { runNodeClient } from 'mine-labs/client';
import { createScenarioBot, prepareScenarioBot } from './scenario-bot.ts';
import { waitForClientTicks } from './client-ticks.ts';
import { planHunt, provision } from '../../../src/dusk.mjs';

await runNodeClient(async session => {
  const bot = createScenarioBot(session);
  bot._client.once('login', ({ isHardcore }) => {
    if (typeof isHardcore !== 'boolean') return;
    bot.game.hardcore = isHardcore;
    bot.on('game', () => { bot.game.hardcore = isHardcore; });
  });
  const client = new Client({ name: 'dusk', version: '1' });
  const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR;
  const { request, policy, herd, distance, clock } = session.scenario.params;
  const record = (key, data) => {
    session.log(key + ' ' + JSON.stringify(data));
    writeFileSync(join(artifacts, key + '.json'), JSON.stringify(data));
  };
  try {
    await prepareScenarioBot(bot, session);
    await using runtime = await createMinecraftRuntime(bot, {
      incidents: { directory: join(artifacts, 'incidents') },
      botData: { storage: { kind: 'persistent', root: join(artifacts, 'bot-data') },
        identity: { worldId: session.scenario.name, scope: { kind: 'bot', botId: session.username } } },
    });
    const server = createMinecraftMcpServer(runtime, session.username);
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { signal: session.signal });
    const observe = async () => (await call('view_status', { rationale: 'Verify trial state.', response_format: 'json' })).structuredContent;
    try {
      session.prepared();
      await session.start;
      for (let i = 0; i < 120 && bot.time.timeOfDay < clock; i++) await waitForClientTicks(bot, 3, session.signal);
      await waitForClientTicks(bot, 10, session.signal);
      const initial = await observe();
      const status = initial?.response?.data?.result?.situation;
      const animals = status?.nearby.mobs.find(mob => mob.name === request.hunt.mob_name && mob.age === 'adult');
      const plan = planHunt(policy, request, initial);
      record('initial', { policy, plan, herd: animals?.count, distance: animals?.nearest.distance,
        tick: status?.clock.timeOfDay, hardcore: bot.game.hardcore, health: status?.vitals.health, position: status?.position });
      if (!plan || !bot.game.hardcore || Math.abs(plan.tick - clock) > 60 ||
          animals?.count !== herd || Math.abs(animals.nearest.distance - distance) > 5) {
        throw new Error('Unmatched starting state');
      }
      const { steps } = await provision({ plan, call, record });
      const end = await observe();
      const final = end?.response?.data?.result?.situation;
      const idle = end?.foreground?.active === null && end.foreground.awaitingResult === null && !end.foreground.storageError;
      record('final', { steps, idle, health: final?.vitals.health, position: final?.position, tick: final?.clock.timeOfDay });
      const completed = idle && steps.length === 3 && steps.every(step => step.state === 'settled');
      session.finish({ status: completed ? 'succeeded' : 'failed', detail: completed ? 'Three settled actions' : 'Incomplete transition' });
    } finally {
      await client.close();
      await server.close();
    }
  } catch (error) {
    if (!session.signal.aborted) {
      record('error', { message: String(error?.message ?? error).slice(0, 500) });
      session.finish({ status: 'failed', detail: 'Trial error' });
    }
  }
});
