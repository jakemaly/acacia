import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openai, play, gameplaySystemPrompt } from '../src/pi.mjs';
import { gameTools, gameArguments, hostileWithdrawalHint, statusContent } from '../src/game-tools.mjs';
import { openObjectiveLedger } from '../src/objective-ledger.mjs';

const overflow = 'Your input exceeds the context window of this model. Please adjust your input and try again.';
const checkpoint = 'Defeat the dragon. Acacia is at a Nether fortress. Retrieve the pending action before moving.';

test('only an independent hostile takeover exposes the optional defensive withdrawal control', () => {
  const response = error => ({ data: { state: 'refused', code: 'ACTION_BUSY', error } });
  const error = 'No new action started; body owner: hostile_reflex. Wait for physical ownership to become available.';
  const hint = hostileWithdrawalHint(response(error), { hasPolicy: true, objectiveHarness: true });
  assert.match(hint, /discover_skill.*set_survival_policy.*use_skill/s);
  assert.match(hint, /defend_only.*retreat/s);
  assert.match(hint, /shield.*melee.*bow/s);
  assert.match(hint, /revision/);
  assert.match(hint, /check status for separation and available movement/i);
  assert.equal(hostileWithdrawalHint(response(error), { hasPolicy: false, objectiveHarness: true }), undefined);
  assert.equal(hostileWithdrawalHint(response(error.replace('hostile_reflex', 'fire_reflex')),
    { hasPolicy: true, objectiveHarness: true }), undefined);
  assert.equal(hostileWithdrawalHint({ data: { state: 'refused', code: 'ACTION_BUSY', activeActionId: '123',
    error: 'No new action started; body owner: hostile_reflex. Call wait_for_action with activeActionId to retrieve its result.' } },
  { hasPolicy: true, objectiveHarness: true }), undefined);
  assert.equal(hostileWithdrawalHint({ data: { state: 'refused', code: 'INVALID_ARGUMENTS', error } },
    { hasPolicy: true, objectiveHarness: true }), undefined);
  assert.match(hostileWithdrawalHint(response(error), { hasPolicy: true, objectiveHarness: false }), /set_survival_policy/);
});

test('Acacia resolves Terra explicitly and keeps Luna as the default OAuth model', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-model-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'auth.json'), JSON.stringify({ openai: {
    type: 'oauth', access: 'fixture', refresh: 'fixture', expires: Date.now() + 3_600_000,
  } }));
  const { model } = await openai(directory, { modelId: 'gpt-6.1-terra' });
  assert.equal(model.id, 'gpt-6.1-terra');
  assert.equal(model.api, 'openai-responses');
  assert.equal((await openai(directory)).model.id, 'gpt-6-luna');
  await assert.rejects(play({ agentDir: directory, modelId: 'gpt-6.1-terra', inference: () => openai(directory) }),
    /Inference did not select gpt-6\.1-terra/);
});

test('construction, storage and furnace modes expose separate argument sets', () => {
  const definition = (name, fields, required) => ({
    name, inputSchema: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(fields.map(field => [field, {}])), required },
  });
  const tools = gameTools([
    definition('build_structure', ['blocks', 'portal_frame', 'rationale'], ['rationale']),
    definition('use_container', ['operation', 'items', 'item_order', 'x'], ['x']),
    definition('view_status', ['response_format'], []),
    definition('view_blocks', ['find', 'cells'], []),
    definition('collect_block', ['block_name', 'count', 'x', 'y', 'z', 'rationale'], ['block_name', 'rationale']),
    definition('smelt_item', ['item_name', 'count', 'fuel_item_name', 'temporary_workstation', 'x', 'y', 'z', 'rationale',
      'submission_id', 'wait_timeout_ms', 'response_format'], ['item_name', 'count', 'fuel_item_name', 'rationale', 'submission_id']),
  ]);
  const find = name => tools.find(tool => tool.name === name);
  assert.deepEqual(Object.keys(find('build_structure').inputSchema.properties), ['blocks', 'rationale']);
  assert.deepEqual(find('build_portal_frame').inputSchema.required, ['rationale', 'portal_frame']);
  assert.equal(find('build_portal_frame').target, 'build_structure');
  assert.equal(find('use_container').inputSchema.properties.item_order, undefined);
  assert.deepEqual(find('use_container').inputSchema.properties.operation.enum, ['deposit', 'withdraw']);
  assert.equal(find('use_container').inputSchema.properties.operation.default, undefined);
  assert.ok(find('use_container').inputSchema.required.includes('items'));
  assert.equal(find('inspect_container').inputSchema.properties.items, undefined);
  assert.deepEqual(gameArguments(find('inspect_container'), { x: 2 }), { x: 2, operation: 'inspect' });
  assert.equal(find('organize_container').inputSchema.properties.items, undefined);
  assert.deepEqual(gameArguments(find('organize_container'), { x: 2, item_order: ['stone'] }),
    { x: 2, item_order: ['stone'], operation: 'organize' });
  assert.deepEqual(gameArguments(find('view_status'), { rationale: 'Check.' }),
    { rationale: 'Check.', response_format: 'json' });
  assert.deepEqual(gameArguments(find('view_status'), { detail: 'full', rationale: 'Count.' }),
    { rationale: 'Count.' });
  assert.deepEqual(gameArguments(find('view_blocks'), { find: { block_names: ['lava'] } }).find,
    { block_names: ['lava'], limit: 4 });
  assert.equal(gameArguments(find('view_blocks'), { find: { limit: 20 } }).find.limit, 20);
  assert.deepEqual(Object.keys(find('collect_block').inputSchema.properties), ['block_name', 'count', 'rationale']);
  assert.ok(find('collect_block').inputSchema.required.includes('count'));
  assert.deepEqual(find('collect_exact_block').inputSchema.required, ['block_name', 'rationale', 'x', 'y', 'z']);
  assert.equal(find('collect_exact_block').inputSchema.properties.count, undefined);
  assert.equal(find('collect_exact_block').target, 'collect_block');
  const carriedFurnace = find('smelt_item');
  const existingFurnace = find('smelt_at_furnace');
  assert.deepEqual(Object.keys(carriedFurnace.inputSchema.properties), ['item_name', 'count', 'fuel_item_name', 'rationale']);
  assert.deepEqual(existingFurnace.inputSchema.required, ['item_name', 'count', 'fuel_item_name', 'rationale', 'x', 'y', 'z']);
  const smelt = { item_name: 'raw_iron', count: 16, fuel_item_name: 'coal' };
  assert.deepEqual(gameArguments(carriedFurnace, smelt), { ...smelt, temporary_workstation: true });
  assert.deepEqual(gameArguments(existingFurnace, { ...smelt, x: -3, y: 70, z: 9 }),
    { ...smelt, temporary_workstation: false, x: -3, y: 70, z: 9 });
});

test('raw emergency actions expose only fields accepted by the chosen operation', () => {
  const fields = ['operation', 'x', 'y', 'z', 'yaw', 'pitch', 'block_name', 'face', 'entity_id', 'hand', 'state', 'ticks', 'rationale'];
  const tools = gameTools([{ name: 'raw_action', inputSchema: { type: 'object', additionalProperties: false,
    properties: Object.fromEntries(fields.map(field => [field, {}])), required: ['operation', 'rationale'] } }]);
  const find = name => tools.find(tool => tool.name === name);
  const expected = {
    raw_look_at: ['x', 'y', 'z'], raw_look_angles: ['yaw', 'pitch'], raw_dig: ['x', 'y', 'z'],
    raw_place: ['block_name', 'x', 'y', 'z', 'face'], raw_swing: ['entity_id'],
    raw_use_item: ['hand'], raw_control: ['state', 'ticks'],
  };
  for (const [name, keys] of Object.entries(expected)) {
    const tool = find(name);
    assert.ok(tool, name);
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [...keys, 'rationale'].sort());
    assert.equal(gameArguments(tool, {}).operation, name === 'raw_look_at' || name === 'raw_look_angles'
      ? 'look' : name.slice(4));
  }
  assert.deepEqual(find('raw_dig').inputSchema.required.sort(), ['rationale', 'x', 'y', 'z']);
});

test('gameplay instructions describe the adapted foreground protocol', () => {
  const prompt = gameplaySystemPrompt();
  assert.match(prompt, /automatically/i);
  assert.match(prompt, /wait_for_action/i);
  assert.doesNotMatch(prompt, /submission_id|wait_timeout_ms/);
});

test('compact status keeps actionable facts and foreground IDs', () => {
  const payload = {
    foreground: { active: null, awaitingResult: { actionId: 'carry-123', action: 'navigate' } },
    response: { format: 'json', data: { result: { status: 'succeeded', situation: {
      observedAt: '2026-11-14T01:00:00Z', dimension: 'the_nether', gameMode: 'survival',
      vitals: { health: 14, food: 19, saturation: 3, burning: false, airSupplyTicks: 300 },
      position: { x: -68.4, y: 66, z: 82.2, onGround: true, inWater: false, inLava: false },
      activity: { owner: 'idle', activeAction: null }, clock: { phase: null },
      mobility: { scaffold: { item: 'cobblestone', blocks: 42 } },
      inventory: { freeSlots: 3, stacks: [{ name: 'shield', count: 1, slot: 45, location: 'off-hand', durability: { remaining: 12, maximum: 336 } },
        { name: 'blaze_rod', count: 6, slot: 12, location: 'main', durability: null }] },
      nearby: { rangeBlocks: 16, hostiles: [{ name: 'blaze', distance: 4, position: { x: -66, y: 67, z: 83 }}],
        mobs: [{ name: 'remote_example' }], droppedItems: [] },
    } } } },
  };
  const [block] = statusContent(payload);
  assert.match(block.text, /the_nether.*-68\.4/s);
  assert.match(block.text, /14\/20/);
  assert.match(block.text, /shield.*12\/336/);
  assert.match(block.text, /blaze_rod.*6/);
  assert.match(block.text, /carry-123/);
  assert.match(block.text, /blaze.*-66/);
  assert.doesNotMatch(block.text, /remote_example/);
});

for (const reason of ['threshold', 'overflow', 'productive wait', 'foreground contract', 'dropped admission', 'dropped SSE admission', 'objective contract', 'objective recovery', 'objective compaction', 'busy objective']) {
  const batch = reason === 'productive wait';
  const dropped = reason.includes('dropped');
  const foreground = reason === 'foreground contract';
  const resumedObjective = reason === 'objective recovery';
  const compactedObjective = reason === 'objective compaction';
  const busyObjective = reason === 'busy objective';
  const objective = reason === 'objective contract' || resumedObjective || compactedObjective || busyObjective;
  const monitored = batch || dropped || foreground || objective;
  const action = objective ? 'run_objective' : foreground ? 'smelt_item' : batch ? 'collect_block' : 'navigate';
  const actionId = objective ? '12345678-1234-1234-1234-123456789abc' : '1234-abcd';
  const busyError = 'No new action started; body owner: hostile_reflex. Wait for physical ownership to become available.';
  const busyResponse = { format: 'json', data: { state: 'refused', code: 'ACTION_BUSY', error: busyError } };
  test(resumedObjective ? 'Pi restores the native objective from fresh state without replaying the previous model session'
    : compactedObjective ? 'Pi retains verified native objective evidence and appends live observations after compaction'
    : busyObjective ? 'Pi directs a refused objective to the exposed owner status check'
    : objective ? 'Pi records a native objective through the existing foreground protocol'
    : batch ? 'Pi waits through a productive collection and hands back the final receipt'
    : foreground ? 'Pi finishes a foreground tool from its catalogue contract without model wait arguments'
    : dropped ? `Pi replays an identical submission after ${reason}`
    : `Pi continues a pending Minecraft action after ${reason} compaction`, { timeout: 10_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mine-pi-'));
    const socket = join(directory, 'mcp.sock');
    const calls = [];
    let submitted;
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') return response.writeHead(405).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks));
      if (id === undefined) return response.writeHead(202).end();
      let result;
      if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      if (method === 'tools/list') result = { tools: [action, 'wait_for_action', 'cancel_foreground_action',
        'view_status', 'fixture_0', ...(busyObjective ? ['read_recent_events', 'set_survival_policy'] : [])].map(name => ({
          name, inputSchema: monitored && name === action ? { type: 'object', properties: {
            submission_id: { type: 'string' }, wait_timeout_ms: { type: 'integer' }, response_format: { type: 'string' },
            ...(objective && { objective: { type: 'object', additionalProperties: true } }),
          }, required: ['submission_id'] } : { type: 'object' },
        })) };
      if (method === 'tools/call') {
        calls.push(params.name);
        const reports = {
          fixture_0: 'Earlier exploration notes. '.repeat(4000),
          navigate: 'Action ID: 1234-abcd\nThe navigation is pending.',
          wait_for_action: 'Navigation completed.',
        };
        result = { content: [{ type: 'text', text: reports[params.name] }] };
        if (monitored && params.name === 'view_status') {
          result = { content: [], structuredContent: {
            ...(resumedObjective && { foreground: { active: { actionId, action: 'run_objective' }, awaitingResult: null } }),
            response: { format: 'json', data: { result: {
            status: 'succeeded', situation: {
              dimension: 'overworld', gameMode: 'survival', observedAt: '2026-12-03T00:00:00Z',
              position: { x: 1, y: 64, z: 3, onGround: true }, vitals: { health: 16, food: 18, saturation: 4 },
              inventory: { stacks: [], freeSlots: 36 }, mobility: { scaffold: { blocks: 0 } },
              nearby: { hostiles: [], players: [{ username: 'PrivateSpectator' }], rangeBlocks: 16 },
              activity: { owner: busyObjective ? 'hostile_reflex' : 'idle' }, clock: { phase: null },
            },
          } } } } };
        } else if (busyObjective && params.name === action) {
          result = { content: [{ type: 'text', text: busyError }], isError: true, structuredContent: {
            response: busyResponse,
            notifications: { unreadCount: 64, recentPreview: ['PrivateSpectator'],
              hint: 'Use read_recent_events to read and advance through recent events.' },
          } };
        } else if (monitored && params.name !== 'fixture_0') {
          const args = params.arguments;
          const format = args.response_format;
          if (params.name === action) {
            assert.equal(format, 'json');
            assert.equal(args.wait_timeout_ms, undefined);
            assert.ok(args.submission_id);
            if (submitted) assert.deepEqual(args, submitted);
            else {
              submitted = args;
              if (reason === 'dropped SSE admission') return response.writeHead(200, {
                'content-type': 'text/event-stream',
              }).end();
              if (dropped) return response.destroy();
            }
          } else assert.equal(args.action_id, actionId);
          const accepted = { state: 'accepted', actionId };
          const pending = { state: 'pending', actionId, progress: { progress: { state: 'running' },
            ...(objective && { request: { evidence: { checkpoint: { completed: 1, step: 2, childAction: 'equip' } } } }) },
            vitalsDuringWait: { healthBefore: 20, healthAfter: 20 }, duringWait: { checkpointDelta: { gained: 4 } } };
          const settled = { state: 'settled', actionId, output: { action, ...(objective && { result: {
            status: 'succeeded', objective: { steps: [{ status: 'succeeded' }, { status: 'succeeded' }] },
          } }) } };
          const markdown = `Action ID: ${actionId}\n\n## \`${action}\`\n${foreground ? 'Smelted 16 iron.' : batch ? 'Inventory gained: 8' : 'Navigation completed.'}`;
          const firstWait = calls.filter(name => name === 'wait_for_action').length === 1;
          const data = params.name === action ? accepted : firstWait && !resumedObjective && (batch || foreground || objective) ? pending : settled;
          result = format === 'json' ? { content: [], structuredContent: { response: { format, data } } } :
            { content: [{ type: 'text', text: markdown }], structuredContent: { response: { format, markdown } } };
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }).listen(socket);
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });
    await once(server, 'listening');
    await writeFile(join(directory, 'auth.json'), JSON.stringify({ openai: {
      type: 'oauth', access: 'fixture', refresh: 'fixture', expires: Date.now() + 3_600_000,
    } }));
    const resumeSession = resumedObjective ? join(directory, 'previous.jsonl') : undefined;
    if (resumeSession) {
      await writeFile(resumeSession, '{"message":{"role":"user","content":"PrivateSpectator"}}\n');
      const ledger = await openObjectiveLedger(directory);
      await ledger.admitted(actionId, { kind: 'prepare' });
      await ledger.progressed({ actionId, state: 'running', completed: 1, total: 2 });
    }
    const signal = new AbortController();
    let gameTurns = 0;
    const inference = async agentDir => {
      const { model, runtime } = await openai(agentDir);
      const stream = runtime.streamSimple.bind(runtime);
      const prepareRequest = runtime.prepareRequest.bind(runtime);
      runtime.prepareRequest = async (target, options) => {
        const prepared = await prepareRequest(target, options);
        return { ...prepared, provider: { ...prepared.provider, streamSimple: (_model, context) => {
          assert.match(JSON.stringify(context.messages), /<conversation>|# Conversation/);
          return scriptedReply(context);
        } } };
      };
      runtime.streamSimple = (target, context, options) => {
        if (JSON.stringify(context.messages).match(/<conversation>|# Conversation/)) {
          return stream(target, context, options);
        }
        return scriptedReply(context);
      };
      function scriptedReply(context) {
        const tool = (name, args = {}) => ({ type: 'toolCall', id: `call_${gameTurns}`, name: `mcp__minecraft__${name}`, arguments: args });
        const reply = (content, stopReason = 'stop', { input = 0, cacheRead = 0, errorMessage } = {}) => {
          const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content,
            stopReason, errorMessage, timestamp: Date.now(), usage: { input, output: 0, cacheRead, cacheWrite: 0,
              totalTokens: input + cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
          return {
            async *[Symbol.asyncIterator]() { yield stopReason === 'error'
              ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: stopReason, message }; },
            async result() { return message; },
          };
        };
        const transcript = JSON.stringify(context.messages);
        if (compactedObjective) {
          if (/<conversation>|# Conversation/.test(transcript)) return reply([{ type: 'text', text: checkpoint }]);
          if (++gameTurns === 1) return reply([tool('use_skill', { skill: 'fixture_0', arguments: {}, rationale: 'Read prior evidence.' })], 'toolUse', { input: 100 });
          if (gameTurns === 2) return reply([tool(action, { objective: { kind: 'prepare' } })], 'toolUse', { input: 100, cacheRead: 630_000 });
          assert.match(transcript, /Acacia context recovery.*prepare.*succeeded.*2\/2 verified steps/s);
          assert.match(transcript, /Current observation.*Health 16\/20/s);
          assert.doesNotMatch(transcript, /PrivateSpectator/);
          return reply([tool('inspect_objectives')], 'toolUse');
        }
        if (resumedObjective) {
          assert.equal(++gameTurns, 1);
          assert.match(transcript, /Acacia context recovery.*prepare.*12345678.*running.*1\/2 verified steps/s);
          assert.match(transcript, /Current observation.*Health 16\/20/s);
          assert.doesNotMatch(transcript, /PrivateSpectator/);
          return reply([tool('wait_for_action', { action_id: actionId, response_format: 'json' })], 'toolUse');
        }
        if (busyObjective) {
          if (++gameTurns === 1) return reply([tool(action, { objective: { kind: 'prepare' } })], 'toolUse');
          const receipt = context.messages.findLast(message => message.role === 'toolResult');
          assert.equal(receipt.isError, true);
          assert.deepEqual(receipt.content, [
            { type: 'text', text: busyError },
            { type: 'text', text: JSON.stringify({ response: busyResponse,
              notifications: { unreadCount: 64, hint: 'Use view_status to recheck body ownership and survival state before retrying.' },
            }) },
            { type: 'text', text: hostileWithdrawalHint(busyResponse, { hasPolicy: true, objectiveHarness: true }) },
          ]);
          return reply([tool('view_status')], 'toolUse');
        }
        if (monitored) {
          assert.equal(++gameTurns, 1);
          return reply([tool(action, objective ? { objective: { kind: 'prepare' } } : foreground ? {} : { ...(batch ? { count: 8 } : {}),
            wait_timeout_ms: dropped ? 20_000 : 2000, submission_id: 'fixture-submission' })], 'toolUse');
        }
        if (transcript.includes('<conversation>') || transcript.includes('# Conversation\\n')) {
          return reply([{ type: 'text', text: checkpoint }]);
        }
        if (++gameTurns === 1) return reply([tool('fixture_0')], 'toolUse', { input: 100 });
        if (gameTurns === 2) return reply([tool('navigate')], 'toolUse', { input: 100, cacheRead: reason === 'threshold' ? 630_000 : 0 });
        if (!transcript.includes(checkpoint)) return reply([], 'error', { errorMessage: overflow });
        assert.match(context.messages.findLast(message => message.role === 'toolResult').content[0].text, /1234-abcd/);
        return reply([tool('wait_for_action', { action_id: '1234-abcd' })], 'toolUse');
      }
      return { model, runtime };
    };
    const events = [];
    await assert.rejects(play({ directory, socket, agentDir: directory, signal: signal.signal, inference,
      collectContext: foreground, resumeSession,
      promptText: 'Defeat the dragon.',
      record(type, payload) {
        events.push({ type, ...payload });
        const doneTool = compactedObjective ? '__inspect_objectives' : busyObjective ? '__view_status'
          : monitored && !resumedObjective ? `__${action}` : '__wait_for_action';
        if (type === 'tool_execution_end' && payload.tool.endsWith(doneTool)) {
          signal.abort(new Error('fixture complete'));
        }
      },
    }), /fixture complete/);
    const transcript = (await readdir(directory)).find(name => name.endsWith('.jsonl') && name !== 'previous.jsonl');
    const entries = (await readFile(join(directory, transcript), 'utf8')).trimEnd().split('\n').map(JSON.parse);
    if (busyObjective) {
      assert.deepEqual(calls, [action, 'view_status']);
      assert.equal(events.find(event => event.type === 'tool_execution_end')?.outcome, 'refused');
      const status = entries.findLast(entry => entry.message?.toolName === 'mcp__minecraft__view_status');
      assert.match(status.message.content[0].text, /Action: hostile_reflex/);
      assert.doesNotMatch(JSON.stringify(entries), /PrivateSpectator/);
      return;
    }
    if (resumedObjective) {
      assert.deepEqual(calls, ['view_status', 'wait_for_action', 'view_status']);
      const { entries: recorded } = JSON.parse(await readFile(join(directory, 'objective-ledger.json'), 'utf8'));
      assert.deepEqual(recorded.map(({ id, state, completed }) => [id, state, completed]), [[actionId, 'succeeded', 2]]);
      assert.doesNotMatch(JSON.stringify(entries), /PrivateSpectator/);
      return;
    }
    if (compactedObjective) {
      assert.equal(events.find(event => event.type === 'compaction_end')?.reason, 'threshold');
      assert.deepEqual(calls, ['fixture_0', action, 'wait_for_action', 'wait_for_action', 'wait_for_action', 'view_status', 'view_status']);
      assert.ok(entries.some(entry => entry.type === 'compaction'));
      return;
    }
    if (monitored) {
      if (foreground) {
        const { tools } = JSON.parse(await readFile(join(directory, 'checkpoint-context.json'), 'utf8'));
        const schema = tools.find(item => item.name === 'mcp__minecraft__smelt_item').parameters;
        for (const key of ['submission_id', 'wait_timeout_ms', 'execution_timeout_ms', 'response_format']) {
          assert.equal(schema.properties[key], undefined);
        }
      }
      assert.deepEqual(calls, dropped ? ['navigate', 'navigate', 'wait_for_action', 'wait_for_action', 'view_status'] :
        [action, 'wait_for_action', 'wait_for_action', 'wait_for_action', 'view_status']);
      assert.equal(events.some(event => event.type === 'mcp_reconnected'), dropped);
      assert.equal(events.find(event => event.type === 'tool_execution_end')?.outcome, 'settled');
      assert.ok(entries.some(entry => entry.message?.content?.[0]?.text?.includes(
        foreground ? 'Smelted 16 iron.' : batch ? 'Inventory gained: 8' : 'Navigation completed.')));
      assert.match(JSON.stringify(entries.find(entry => entry.message?.role === 'toolResult')), /Now.*Health 16\/20/);
      assert.doesNotMatch(JSON.stringify(entries), /PrivateSpectator/);
      if (objective) {
        const { entries: recorded } = JSON.parse(await readFile(join(directory, 'objective-ledger.json'), 'utf8'));
        assert.deepEqual(recorded.map(({ id, kind, state, completed }) => [id, kind, state, completed]),
          [[actionId, 'prepare', 'succeeded', 2]]);
        assert.ok(events.some(event => event.type === 'action_progress' && event.childAction === 'equip' && event.actionId === actionId));
      }
      return;
    }
    assert.deepEqual(calls, ['fixture_0', 'navigate', 'wait_for_action']);
    assert.equal(events.find(event => event.type === 'compaction_end')?.reason, reason);
    assert.ok(entries.some(entry => entry.type === 'compaction' && entry.summary.includes(checkpoint)));
    assert.ok(entries.some(entry => entry.message?.toolName === 'mcp__minecraft__navigate'));
  });
}
