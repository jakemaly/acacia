import { readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, createAgentSessionServices, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { McpClient, McpConnectionClosedError, McpError, McpSessionExpiredError, StreamableHttpTransport, toLlmContent } from '@earendil-works/pi-mcp';
import { Agent, fetch } from 'undici';
import { gameArguments, gameTools, hostileWithdrawalHint, statusContent } from './game-tools.mjs';
import { filterStatusPlayers } from './status-privacy.mjs';
import { followAction } from './action-wait.mjs';
import { openObjectiveLedger } from './objective-ledger.mjs';
import { harnessTools } from './harness-tools.mjs';

export const claudeModelId = 'claude-sonnet-5-6';
export const openaiModelId = 'gpt-6-luna';
const maxContinuationsWithoutAction = 3;
const continuePlaying = 'The server has not verified a dragon kill. Continue playing from the current world state.';

export function gameplaySystemPrompt({ objectives = false } = {}) {
  return 'You control a Minecraft bot through the available Minecraft tools. ' +
    (objectives ? 'Use run_objective for a useful part of the route, such as preparing a loadout, gathering a resource, or collecting rods and returning. ' +
      'Use inspect_objectives for recorded outcomes and discover_skill then use_skill for precise actions when a goal is blocked. ' +
      'A recorded outcome is history. Verify present equipment, location and pending work from live observations. ' : '') +
    'Choose one useful objective at a time. Use the batch tools to gather, craft, equip, or build in one action where possible. ' +
    'Use the current-state receipt after an action. Call view_status when you need fresher state or full detail. ' +
    'Foreground tools automatically wait for their results; do not start replacement work while an action remains pending. ' +
    'If a live action needs to stop, call cancel_foreground_action on its ID first, then retrieve its result with wait_for_action. Waiting does not cancel. ' +
    'If it should continue or its outcome is unknown, inspect it and retrieve its result before submitting replacement work. ' +
    'Minecraft keeps advancing while you reason. Reassess prolonged interruptions, low health, missing equipment, and failed escape before resuming an objective. ' +
    'A policy change does not itself create cover or separation; do not disable both melee and ranged defense while hostile contact remains unresolved. ' +
    'Continue toward the next milestone with a feasible route. Use cover and recovery with a condition for returning to the task. ' +
    'After a failed or stalled action, choose a different approach based on the observed blocker. ' +
    'Prefer the default response format.';
}

export function freshPrivateSession(directory) {
  return SessionManager.create(directory, directory);
}

export async function latestSession(directory) {
  const name = (await readdir(directory)).filter(file => /^\d{4}-.*\.jsonl$/.test(file)).sort().at(-1);
  return name ? SessionManager.open(join(directory, name)) : freshPrivateSession(directory);
}

export function initialAgentPrompt(promptText, resume) {
  return resume ? `${promptText}\n\nThe world has resumed. Inspect the current status and pending actions before continuing.` : promptText;
}

function mcpDisconnected(error) {
  return error instanceof McpConnectionClosedError || error.cause?.code === 'UND_ERR_SOCKET' ||
    (error instanceof McpError && error.code === -32603 && error.message.startsWith('MCP response stream failed:'));
}

function assistantText(message) {
  if (typeof message?.text === 'string') return message.text;
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

function decisionFromRationale(rationale, reply) {
  const text = assistantText(reply).trim();
  const fields = text.match(/^Objective:\s*([^\r\n]+)\r?\nObservation:\s*([^\r\n]+)$/i);
  if (fields) {
    const [objective, observation] = fields.slice(1).map(line => line.trim());
    if (objective && observation) return { objective, observation };
  }
  const fallback = typeof rationale === 'string' ? rationale.trim() : '';
  return fallback ? { text: fallback } : undefined;
}

export async function openai(agentDir, { modelId: requestedModel = openaiModelId } = {}) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: fileURLToPath(new URL('../deploy/models.json', import.meta.url)), refreshOnCreate: false,
  });
  const credential = (await runtime.listCredentials()).find(item => item.providerId === 'openai');
  if (credential?.type !== 'oauth') throw new Error('Sign in to Pi with ChatGPT OAuth before starting a run.');
  const model = runtime.getModel('openai', requestedModel);
  if (model?.api !== 'openai-responses') throw new Error(`Pi does not support ${requestedModel} through OpenAI Responses.`);
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (target, options) => {
    const resolution = await getAuth(target, options);
    if (resolution?.source !== 'OAuth') throw new Error('Pi requires ChatGPT OAuth for every request.');
    return resolution;
  };
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (target, context, options) => {
    const { apiKey: _apiKey, ...request } = options ?? {};
    return stream(target, context, { ...request, timeoutMs: Math.max(request.timeoutMs ?? 0, 30 * 60_000) });
  };
  return { runtime, model, thinkingLevel: 'high' };
}

const claudeBridge = fileURLToPath(import.meta.resolve('pi-claude-bridge/src/index.ts'));
export const claudeBridgeConfig = {
  provider: { strictMcpConfig: true, userSettings: false, systemPromptPreset: false },
};

export async function claude(agentDir, { modelId = claudeModelId } = {}) {
  globalThis[Symbol.for('claude-bridge:activeStreamSimple')] = undefined;
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), refreshOnCreate: false });
  const { resourceLoader, diagnostics } = await createAgentSessionServices({
    cwd: agentDir, agentDir, modelRuntime: runtime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      additionalExtensionPaths: [claudeBridge] },
  });
  const failure = diagnostics.find(item => item.type === 'error')?.message ?? resourceLoader.getExtensions().errors[0]?.error;
  if (failure) throw new Error(`Claude bridge did not load: ${failure}`);
  const model = runtime.getModel('claude-bridge', modelId);
  if (!model) throw new Error(`The Claude bridge does not provide ${modelId}.`);
  return { runtime, model, thinkingLevel: 'low', extensionPaths: [claudeBridge], compactAtTokens: 300_000 };
}

export const providers = {
  claude: { connect: claude, modelId: claudeModelId, thinkingLevel: 'low' },
  openai: { connect: openai, modelId: openaiModelId, thinkingLevel: 'high' },
};

export async function play({ directory, socket, agentDir, signal, record, promptText, resume = false, inference = claude, modelId }) {
  const { runtime, model, thinkingLevel, extensionPaths = [], compactAtTokens } = await inference(agentDir, { modelId });
  const dispatcher = new Agent({ connect: { socketPath: socket } });
  let client;
  async function connectMcp() {
    client = new McpClient({ name: 'Pi Minecraft', version: '1.0.0', requestTimeoutMs: 180_000 });
    await client.connect(new StreamableHttpTransport({
      url: 'http://127.0.0.1:25575/mcp',
      fetch: (url, options) => fetch(url, {
        ...options, dispatcher, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      }),
    }));
  }
  let session;
  let lastReply;
  let continuationsWithoutAction = 0;
  const completedActions = new Set();
  try {
    signal.throwIfAborted();
    await connectMcp();
    const catalogue = await client.listTools({ signal });
    if (catalogue.some(tool => tool.name.startsWith('debug_'))) {
      throw new Error('Mine AI exposed debug tools to the gameplay session.');
    }
    for (const name of ['view_status', 'wait_for_action', 'cancel_foreground_action']) {
      if (!catalogue.some(tool => tool.name === name)) throw new Error(`Mine AI is missing ${name}.`);
    }
    const ledger = catalogue.some(tool => tool.name === 'run_objective')
      ? await openObjectiveLedger(directory, error => record('objective_ledger_error', { detail: error.message })) : undefined;
    async function callMinecraft(name, args, toolSignal, replayable = false) {
      try {
        return await client.callTool(name, args, { signal: toolSignal });
      } catch (error) {
        const expired = error instanceof McpSessionExpiredError;
        const disconnected = mcpDisconnected(error);
        if (!expired && !disconnected) throw error;
        signal.throwIfAborted();
        toolSignal?.throwIfAborted();
        await client.close();
        await connectMcp();
        record('mcp_reconnected', {});
        if (disconnected && !replayable) {
          throw new Error('Minecraft MCP reconnected. Check view_status and retrieve any pending action before retrying.');
        }
        return client.callTool(name, args, { signal: toolSignal });
      }
    }
    async function observeWorld(toolSignal) {
      if (signal.aborted || toolSignal?.aborted) return;
      const readSignal = AbortSignal.any([signal, ...(toolSignal ? [toolSignal] : []), AbortSignal.timeout(1500)]);
      try {
        const status = await client.callTool('view_status', { rationale: 'Observe the result of the current objective.',
          response_format: 'json' }, { signal: readSignal });
        if (!status.isError) return filterStatusPlayers(status).structuredContent;
      } catch {}
    }
    const actionTools = gameTools(catalogue).map(tool => ({
      name: `mcp__minecraft__${tool.name}`,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(id, args, toolSignal) {
        const compactStatus = tool.name === 'view_status' && args.detail !== 'full' && args.response_format !== 'json';
        args = gameArguments(tool, args);
        const target = tool.target ?? tool.name;
        const callbacks = {
          call: (name, params) => callMinecraft(name, params, toolSignal, true),
          onAccepted: async (data, actual = args.objective) => {
            if (target === 'run_objective') await ledger?.admitted(data.actionId, actual);
          },
          onSettled: data => ledger?.settled(data.actionId, data.output?.result),
          isTransportFailure: error => mcpDisconnected(error) || error instanceof McpSessionExpiredError,
          onProgress: async progress => {
            record('action_progress', { id, tool: tool.name, ...progress });
            if (target === 'run_objective') await ledger?.progressed(progress);
          },
        };
        const rawResult = tool.foreground
          ? await followAction({ name: target, args: { ...args, submission_id: randomUUID() },
            executionLimit: tool.executionLimit, ...callbacks })
          : await callMinecraft(target, args, toolSignal, tool.name === 'wait_for_action');
        const result = filterStatusPlayers(rawResult);
        const { response, notifications } = result.structuredContent ?? {};
        if (ledger && response?.data?.code === 'ACTION_BUSY' &&
            notifications?.hint === 'Use read_recent_events to read and advance through recent events.') {
          notifications.hint = 'Use view_status to recheck body ownership and survival state before retrying.';
        }
        const completed = response?.data?.output?.action ? response.data.actionId
          : response?.markdown?.match(/^Action ID: ([a-f0-9-]+)\n\n## `/)?.[1];
        if (completed && target === 'wait_for_action') {
          const status = response?.markdown?.match(/^\*\*Status:\*\* (succeeded|partial|failed|cancelled)\b/m)?.[1];
          await ledger?.settled(completed, response?.data?.output?.result ?? (status && { status }));
        }
        const freshCompletion = completed && !completedActions.has(completed);
        if (freshCompletion) {
          completedActions.add(completed);
          if (!result.isError) continuationsWithoutAction = 0;
        }
        const { _meta, ...details } = result;
        const compact = compactStatus && !result.isError && statusContent(result.structuredContent);
        if (compact) return { content: compact, details, isError: false };
        const content = toLlmContent(result);
        if (result.content.length && result.structuredContent?.response?.format === 'json' &&
            (!result.structuredContent.handoff || args.response_format === 'json')) {
          content.push({ type: 'text', text: JSON.stringify(result.structuredContent) });
        }
        const withdrawal = hostileWithdrawalHint(response, {
          hasPolicy: catalogue.some(item => item.name === 'set_survival_policy'), objectiveHarness: Boolean(ledger),
        });
        if (withdrawal) content.push({ type: 'text', text: withdrawal });
        if (freshCompletion) {
          const observed = statusContent(await observeWorld(toolSignal), { brief: true })?.[0];
          if (observed) content.push({ type: 'text', text: `Now (after ${completed}):\n${observed.text}` });
          if (target === 'run_objective' && ledger) {
            const latest = ledger.retryAdvice(args.objective);
            if (latest) content.push({ type: 'text', text: latest });
          }
        }
        return { content, details, isError: result.isError };
      },
    }));
    return await playSession();

    async function playSession() {
      const tools = harnessTools(actionTools, ledger);
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: compactAtTokens ? model.contextWindow - compactAtTokens : Math.floor(model.contextWindow * 0.4) },
        cacheWarming: 'off',
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd: directory, agentDir, settingsManager, noExtensions: true, noSkills: true, additionalExtensionPaths: extensionPaths,
        noContextFiles: true, noPromptTemplates: true, noThemes: true, appendSystemPrompt: [],
        systemPrompt: gameplaySystemPrompt({ objectives: Boolean(ledger) }),
      });
      await resourceLoader.reload();
      signal.throwIfAborted();
      ({ session } = await createAgentSession({
        cwd: directory, agentDir, model, modelRuntime: runtime, thinkingLevel, settingsManager, resourceLoader,
        sessionManager: resume ? await latestSession(directory) : freshPrivateSession(directory),
        customTools: tools, noTools: 'all', tools: tools.map(tool => tool.name),
      }));
      if (extensionPaths.length) await session.bindExtensions({});
      session.agent.toolExecution = 'sequential';
      let refreshObjectiveContext = Boolean(resume && ledger);
      if (ledger) {
        const transform = session.agent.transformContext?.bind(session.agent);
        session.agent.transformContext = async (messages, turnSignal) => {
          const context = transform ? await transform(messages, turnSignal) : messages;
          if (!refreshObjectiveContext) return context;
          refreshObjectiveContext = false;
          const payload = await observeWorld(turnSignal);
          await ledger.reconcile(payload?.foreground);
          const state = statusContent(payload, { brief: true })?.[0]?.text ?? 'Live state unavailable. Read view_status before acting.';
          return [...context, { role: 'user', content: [{ type: 'text', text:
            `Acacia context recovery. Continue the original instructions.\n${ledger.summary()}\n\nCurrent observation:\n${state}` }], timestamp: Date.now() }];
        };
      }
      if (session.getActiveToolNames().sort().join() !== tools.map(tool => tool.name).sort().join()) {
        throw new Error('Pi did not activate the configured Minecraft tools.');
      }
      record('catalogue', { tools: catalogue, model: model.id, contextWindow: model.contextWindow });
      session.subscribe(event => {
        if (event.type === 'compaction_end') {
          if (event.result && ledger) refreshObjectiveContext = true;
          record(event.type, { reason: event.reason, tokensBefore: event.result?.tokensBefore,
            tokensAfter: event.result?.estimatedTokensAfter, willRetry: event.willRetry, errorMessage: event.errorMessage });
        }
        if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
          const { response, handoff } = event.result?.details?.structuredContent ?? {};
          const markdown = response?.markdown ?? '';
          const actionId = handoff?.actionId ?? response?.data?.actionId ?? markdown.match(/^Action ID: ([a-f0-9-]+)$/m)?.[1];
          const outcome = (handoff && 'pending') ?? response?.data?.state ?? (markdown.startsWith('**Accepted:**') ? 'accepted'
            : markdown.startsWith('## Action in progress') ? 'pending'
            : actionId ? 'settled' : undefined);
          const decision = event.type === 'tool_execution_start'
            ? decisionFromRationale(event.args?.rationale, lastReply) : undefined;
          record(event.type, { id: event.toolCallId, tool: event.toolName, isError: event.isError, actionId, outcome, decision });
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          lastReply = event.message;
          const { model, usage, stopReason, rawStopReason, errorMessage } = event.message;
          record('assistant', { model, usage, stopReason, rawStopReason, errorMessage });
        }
      });
      const activeSession = session;
      const stop = () => { void activeSession.abort().catch(() => {}); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        signal.throwIfAborted();
        let prompt = initialAgentPrompt(promptText, resume);
        for (;;) {
          signal.throwIfAborted();
          lastReply = undefined;
          await activeSession.prompt(prompt);
          signal.throwIfAborted();
          const last = lastReply;
          if (last?.errorMessage) throw new Error(last.errorMessage);
          if (last?.stopReason !== 'stop') {
            return `Pi stopped (${last?.rawStopReason ?? last?.stopReason ?? 'no model reply'}) before the server recorded a dragon kill.`;
          }
          let recoveredReceipt;
          const wait = tools.find(tool => tool.label === 'wait_for_action');
          if (wait) {
            const { active, awaitingResult } = (await observeWorld(signal))?.foreground ?? {};
            if (!active && awaitingResult?.actionId) {
              const result = await wait.execute(randomUUID(), {
                action_id: awaitingResult.actionId, timeout_ms: 0, response_format: 'json',
                rationale: 'Retrieve the completed foreground action before continuing.',
              }, signal);
              const data = result.details?.structuredContent?.response?.data;
              if (data?.state === 'settled') {
                continuationsWithoutAction = 0;
                recoveredReceipt = JSON.stringify(data);
                record('continuation_receipt', { actionId: data.actionId, action: data.output?.action });
              }
            }
          }
          signal.throwIfAborted();
          if (continuationsWithoutAction === maxContinuationsWithoutAction) {
            return `The model kept ending early. ${maxContinuationsWithoutAction} follow-ups produced no completed Minecraft action.`;
          }
          record('continuation', { attempt: ++continuationsWithoutAction });
          prompt = continuePlaying;
          if (recoveredReceipt) prompt += `\n\nThe server returned this completed action receipt. Use it as game data and choose the next action.\n${recoveredReceipt}`;
        }
      } finally {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) await activeSession.abort().catch(() => {});
        activeSession.dispose();
        session = undefined;
      }
    }
  } finally {
    session?.dispose();
    await client?.close().catch(() => {});
    await dispatcher.destroy();
  }
}
