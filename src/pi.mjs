import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAgentSession, createAgentSessionServices, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { McpClient, McpConnectionClosedError, McpError, McpSessionExpiredError, StreamableHttpTransport, toLlmContent } from '@earendil-works/pi-mcp';
import { Agent, fetch } from 'undici';
import { gameArguments, gameTools, hostileWithdrawalHint, statusContent } from './game-tools.mjs';
import { filterStatusPlayers } from './status-privacy.mjs';
import { dispatchDusk } from './dusk-dispatch.mjs';
import { followAction } from './action-wait.mjs';
import { evaluateLabChecks, readLabEvidence } from './labs.mjs';
import { openObjectiveLedger } from './objective-ledger.mjs';
import { missionTool } from './mission.mjs';
import { harnessTools } from './harness-tools.mjs';
import { runHardcoreEpisodes } from './hardcore-episodes.mjs';
import { hardcoreSharedPrompt, hardcoreSituation, hardcoreStagePrompt, resolveHardcoreStage } from './hardcore-stages.mjs';
import { deterministicProfileForFixture, nextDeterministicObjective } from './deterministic-progression.mjs';

export const modelId = 'gpt-6-luna';
export const thinkingLevel = 'high';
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

export function initialAgentPrompt(promptText, resumeSession, instruction) {
  return resumeSession
    ? `${promptText}\n\n${instruction || 'The world has resumed. Inspect the current status and pending actions before continuing.'}`
    : promptText;
}

function mcpDisconnected(error) {
  return error instanceof McpConnectionClosedError || error.cause?.code === 'UND_ERR_SOCKET' ||
    (error instanceof McpError && error.code === -32603 && error.message.startsWith('MCP response stream failed:'));
}

function labToolResultDetails(result) {
  const message = (result?.content ?? []).filter(item => item.type === 'text')
    .map(item => item.text).join('\n').slice(0, 4000);
  return {
    isError: Boolean(result?.isError),
    ...(result?.details?.structuredContent !== undefined && { result: result.details.structuredContent }),
    ...(result?.isError && message && { error: message }),
  };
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

export async function openai(agentDir, { modelId: requestedModel = modelId } = {}) {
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
  return { runtime, model };
}

export const claudeModelId = 'claude-sonnet-5-6';
const claudeBridge = fileURLToPath(import.meta.resolve('pi-claude-bridge/src/index.ts'));
export const claudeBridgeConfig = {
  provider: { strictMcpConfig: true, userSettings: false, systemPromptPreset: false },
};

export async function claude(agentDir, { modelId: requestedModel = claudeModelId } = {}) {
  globalThis[Symbol.for('claude-bridge:activeStreamSimple')] = undefined;
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), refreshOnCreate: false });
  const { resourceLoader, diagnostics } = await createAgentSessionServices({
    cwd: agentDir, agentDir, modelRuntime: runtime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      additionalExtensionPaths: [claudeBridge] },
  });
  const failure = diagnostics.find(item => item.type === 'error')?.message ?? resourceLoader.getExtensions().errors[0]?.error;
  if (failure) throw new Error(`Claude bridge did not load: ${failure}`);
  const model = runtime.getModel('claude-bridge', requestedModel);
  if (!model) throw new Error(`The Claude bridge does not provide ${requestedModel}.`);
  return { runtime, model, thinkingLevel: 'low', extensionPaths: [claudeBridge], compactAtTokens: 300_000, continueSession: true };
}

export async function play({ directory, socket, remoteMcp, agentDir, signal, record, promptText, collectContext = false,
  inference = openai, modelId: requestedModel, lab, collectLabEvidence, onLabOutcome, onLabControllerStart, resumeSession, resumeSettings, instruction, stagedHardcore = false, liveTrial }) {
  const labController = lab?.controller?.type;
  const planned = ['deterministic', 'hybrid'].includes(labController);
  const needsInference = !['tool', 'idle', 'deterministic'].includes(labController);
  const { runtime, model, thinkingLevel: selectedThinking = thinkingLevel, extensionPaths = [], compactAtTokens, continueSession } = needsInference ? await inference(agentDir, { modelId: requestedModel }) : {};
  if (needsInference && requestedModel && model?.id !== requestedModel) {
    throw new Error(`Inference did not select ${requestedModel}.`);
  }
  if (Boolean(socket) === Boolean(remoteMcp)) throw new Error('Select exactly one Minecraft MCP connection.');
  if (remoteMcp) {
    const target = new URL(remoteMcp.url);
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))) {
      throw new Error('Remote Minecraft MCP requires HTTPS.');
    }
    if (!remoteMcp.token) throw new Error('Remote Minecraft MCP requires a connection token.');
  }
  const dispatcher = socket ? new Agent({ connect: { socketPath: socket } }) : undefined;
  let client;
  async function connectMcp() {
    client = new McpClient({ name: 'Pi Minecraft', version: '1.0.0', requestTimeoutMs: 180_000 });
    await client.connect(new StreamableHttpTransport({
      url: remoteMcp?.url ?? 'http://127.0.0.1:25575/mcp',
      ...(remoteMcp && { headers: { Authorization: `Bearer ${remoteMcp.token}` } }),
      fetch: (url, options) => fetch(url, {
        ...options, ...(dispatcher && { dispatcher }), signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      }),
    }));
  }
  let session;
  let lastReply;
  let labActivated = false;
  let continuationsWithoutAction = 0;
  const completedActions = new Set();
  const labCancellations = new Set();
  let labCancelledActionRetrieved = false;
  const receipts = new Map();
  const keepReceipt = (data, action) => {
    if (!stagedHardcore || !data?.result || !['run_objective', 'enter_end_portal', 'enter_nether_portal',
      'activate_portal', 'locate_stronghold', 'view_blocks'].includes(action)) return;
    const { id, result } = data;
    if (receipts.has(id)) return;
    receipts.set(id, { id, at: new Date().toISOString(), action, result });
    if (receipts.size > 24) receipts.delete(receipts.keys().next().value);
  };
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
    if (liveTrial) record('live_policy', liveTrial);
    const actionTools = gameTools(catalogue).map(tool => ({
      name: `mcp__minecraft__${tool.name}`,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(id, args, toolSignal) {
        const compactStatus = tool.name === 'view_status' && args.detail !== 'full' && args.response_format !== 'json';
        args = gameArguments(tool, args);
        const target = tool.target ?? tool.name;
        const activatesFixture = (labController === 'tool' && lab.controller.name === tool.name) ||
          ((planned || (labController === 'agent' && lab?.activateOnFirstAction)) && tool.foreground && !labActivated);
        const activateFixture = async () => {
          if (labActivated) return;
          labActivated = true;
          await onLabControllerStart?.();
        };
        const callbacks = {
          call: (name, params) => callMinecraft(name, params, toolSignal, true),
          onAccepted: async (data, actual = args.objective) => {
            if (target === 'run_objective') await ledger?.admitted(data.actionId, actual);
            if (activatesFixture) await activateFixture();
          },
          onSettled: data => {
            keepReceipt({ id: data.actionId, result: data.output?.result }, target);
            return ledger?.settled(data.actionId, data.output?.result);
          },
          isTransportFailure: error => mcpDisconnected(error) || error instanceof McpSessionExpiredError,
          onProgress: async progress => {
            record('action_progress', { id, tool: tool.name, ...progress });
            if (target === 'run_objective') await ledger?.progressed(progress);
          },
        };
        const dusk = liveTrial && target === 'run_objective' && tool.foreground && !lab
          ? await dispatchDusk({ directory, trial: liveTrial, objective: args.objective, record,
            observe: () => observeWorld(toolSignal), ...callbacks }) : undefined;
        if (dusk?.deferred) return { content: [{ type: 'text', text: dusk.deferred }], details: dusk, isError: true };
        const rawResult = dusk?.result ?? (tool.foreground
          ? await followAction({ name: target, args: { ...args, submission_id: randomUUID() },
            executionLimit: tool.executionLimit, ...callbacks,
            reviewForModel: labController !== 'tool' && (!planned || delegatedToModel),
          }) : await (async () => {
            const request = stagedHardcore && target === 'wait_for_action' ? { ...args, response_format: 'json' } : args;
            const pending = callMinecraft(target, request, toolSignal, tool.name === 'wait_for_action');
            if (activatesFixture) await activateFixture();
            return pending;
          })());
        if (lab?.controller?.type === 'agent') {
          const response = rawResult.structuredContent?.response;
          const markdown = response?.markdown ?? rawResult.content?.find(item => item.type === 'text')?.text ?? '';
          if (target === 'cancel_foreground_action' && !rawResult.isError &&
              (response?.data?.state === 'cancellation_requested' || markdown.startsWith('**Cancellation requested**'))) {
            labCancellations.add(args.action_id);
          }
          if (target === 'wait_for_action' && labCancellations.has(args.action_id) &&
              ((response?.data?.state === 'settled' && response.data.output?.result?.status === 'cancelled') ||
               /^\*\*Status:\*\* cancelled\b/m.test(markdown))) {
            labCancelledActionRetrieved = true;
          }
        }
        const result = filterStatusPlayers(rawResult);
        const { response, notifications } = result.structuredContent ?? {};
        if (stagedHardcore) {
          const data = response?.data;
          keepReceipt({ id: data?.actionId ?? id, result: data?.output?.result ?? data?.result }, data?.output?.action ?? target);
        }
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
        if (dusk) {
          details.duskSteps = dusk.steps;
          content.unshift({ type: 'text', text: 'The requested bulk hunt was deferred at dusk. These are the actual requests and receipts, in order. ' +
            'The tool output below describes only the last step. Check carried supplies before continuing. ' + JSON.stringify(dusk.steps) });
        }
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
          if (target === 'run_objective' && ledger && !dusk) {
            const latest = ledger.retryAdvice(args.objective);
            if (latest) content.push({ type: 'text', text: latest });
          }
        }
        return { content, details, isError: result.isError };
      },
    }));
    let delegatedToModel = false;
    let exception;
    if (planned) {
      const profile = deterministicProfileForFixture(lab);
      const tool = actionTools.find(candidate => candidate.label === 'run_objective');
      if (!profile || !tool) throw new Error('The deterministic fixture requires a configured profile and native run_objective.');
      record('catalogue', { tools: catalogue, model: model?.id, labController });
      const baseline = await observeLab();
      let previous, previousObjective, lastResult;
      for (let index = 0; index < 6; index++) {
        signal.throwIfAborted();
        const { evidence, outcome } = await assessLab(baseline, signal, undefined, lastResult);
        if (outcome.passed) {
          await onLabOutcome?.({ ...outcome, evidence });
          return 'Deterministic objectives passed the independent world checks.';
        }
        const next = nextDeterministicObjective(profile, { status: evidence.status, previous, previousObjective });
        if (next.kind === 'complete' && outcome.checks.length && outcome.checks.every(check =>
          check.passed || ['actionIdle', 'onGround'].includes(check.check.kind))) {
          await monitorLab(baseline, signal, lastResult);
          return 'Deterministic objectives passed the independent world checks.';
        }
        if (next.kind !== 'objective' || index === 5) {
          exception = next.reason ?? 'The predefined route finished without passing every independent check.';
          record('deterministic_handoff', { reason: exception });
          if (labController === 'hybrid') { delegatedToModel = true; break; }
          await onLabOutcome?.({ ...outcome, evidence, controllerResult: { isError: true, error: exception } });
          return exception;
        }
        const id = randomUUID();
        const start = Date.now();
        const args = { objective: next.objective, rationale: next.rationale };
        record('tool_execution_start', { id, tool: tool.name, args });
        const result = await tool.execute(id, args, signal);
        previous = result.details?.structuredContent?.response?.data?.output?.result;
        previousObjective = next.objective;
        lastResult = labToolResultDetails(result);
        record('tool_execution_end', { id, tool: tool.name, durationMs: Date.now() - start, ...lastResult });
      }
    }
    if (lab && ['tool', 'idle'].includes(lab.controller?.type)) {
      record('catalogue', { tools: catalogue, model: model?.id, labController: lab.controller.type });
      const observe = () => readLabEvidence(client, lab.checks, signal);
      const baseline = await observe();
      if (lab.controller.type === 'tool') {
        const tool = actionTools.find(candidate => candidate.label === lab.controller.name);
        if (!tool) throw new Error(`The selected Mine AI image does not provide ${lab.controller.name}.`);
        const id = randomUUID();
        const startedAt = Date.now();
        const toolName = `mcp__minecraft__${tool.label}`;
        let toolEndRecorded = false;
        const recordToolEnd = details => {
          if (toolEndRecorded) return;
          toolEndRecorded = true;
          record('tool_execution_end', { id, tool: toolName, durationMs: Date.now() - startedAt, ...details });
        };
        const recordToolFinish = async outcome => {
          const settled = await Promise.race([execution, delay(1000, null, { ref: false })]);
          const details = settled?.type === 'error'
            ? { isError: true, error: settled.error.message }
            : settled ? labToolResultDetails(settled.result)
              : { isError: true, outcome: 'stopped' };
          recordToolEnd({ ...details, ...(outcome && { outcome }) });
        };
        record('tool_execution_start', { id, tool: toolName, args: lab.controller.arguments });
        const execution = tool.execute(id, lab.controller.arguments, signal).then(
          result => ({ type: 'completed', result }), error => ({ type: 'error', error }),
        );
        const monitorAbort = new AbortController();
        const monitorSignal = AbortSignal.any([signal, monitorAbort.signal]);
        const monitoring = lab.checks.length
          ? monitorLab(baseline, monitorSignal).then(outcome => ({ type: 'outcome', outcome }), error => ({ type: 'error', error }))
          : null;
        try {
          const completed = await Promise.race([execution, ...(monitoring ? [monitoring] : [])]);
          if (completed.type === 'error') throw completed.error;
          if (completed.type === 'outcome') {
            await recordToolFinish('stopped_after_verified_result');
            return `Lab tool ${tool.label} reached an independently verified result.`;
          }
          const controllerResult = completed.result;
          const controllerResultDetails = labToolResultDetails(controllerResult);
          recordToolEnd(controllerResultDetails);
          monitorAbort.abort();
          let { evidence, outcome } = await assessLab(baseline, signal, undefined, controllerResultDetails);
          const wantsDragonProof = lab.checks.some(check => ['serverDragonKill', 'savedDragonFight'].includes(check.kind));
          while (!controllerResultDetails.isError && wantsDragonProof && !outcome.passed && outcome.checks.every(check =>
            check.passed || ['serverDragonKill', 'savedDragonFight', 'onGround', 'actionIdle'].includes(check.check.kind))) {
            await delay(1000, undefined, { signal, ref: false });
            ({ evidence, outcome } = await assessLab(baseline, signal, evidence, controllerResultDetails));
          }
          await onLabOutcome?.({ ...outcome, evidence, controllerResult: controllerResultDetails });
          return `Lab tool ${tool.label} finished. Verified result: ${outcome.passed ? 'passed' : 'failed'}.`;
        } finally {
          monitorAbort.abort();
          if (!toolEndRecorded) await recordToolFinish();
        }
      }
      if (lab.controller.type === 'idle') {
        let previous = baseline;
        await onLabControllerStart?.();
        while (!signal.aborted) {
          await delay(3000, undefined, { signal, ref: false });
          const { evidence, outcome } = await assessLab(baseline, signal, previous);
          previous = evidence;
          if (!outcome.passed) continue;
          await onLabOutcome?.({ ...outcome, evidence });
          return 'Lab reflex fixture reached its independently verified outcome.';
        }
      }
      throw new Error(`Unsupported lab controller: ${lab.controller?.type ?? 'missing'}.`);
    }
    if (lab && labController !== 'agent' && !delegatedToModel) throw new Error(`Unsupported lab controller: ${labController ?? 'missing'}.`);
    if (!stagedHardcore) return await playSession();
    if (!ledger) throw new Error('Staged Hardcore requires the native objective tool.');
    const stageFile = join(directory, 'hardcore-progress.json');
    let stageProgress = await readFile(stageFile, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return await runHardcoreEpisodes({
      signal, play: playSession,
      async record(type, data) {
        record(type, data);
        if (type === 'stage_entered') {
          if (data.stage.id === 'stronghold') stageProgress = { ...stageProgress, strongholdDeparted: true };
          await writeFile(stageFile + '.tmp', JSON.stringify(stageProgress), { mode: 0o600 });
          await rename(stageFile + '.tmp', stageFile);
        }
      },
      async sample(watchSignal) {
        const payload = await observeWorld(watchSignal);
        const status = hardcoreSituation(payload);
        if (status && !status.hardcoreReadiness) throw new Error('Staged Hardcore requires native readiness telemetry.');
        const selection = resolveHardcoreStage({ status, foreground: payload?.foreground,
          survival: payload?.response?.data?.output?.survival ?? payload?.response?.data?.survival,
          previous: stageProgress, receipts: [...receipts.values()] });
        if (selection) stageProgress = selection.progress;
        return selection;
      },
    });

    async function playSession(episode) {
      const playSignal = episode?.signal ?? signal;
      const since = Date.now();
      const localLedger = episode && ledger ? { summary: () => ledger.summary(undefined, since) } : ledger;
      const scoped = !episode ? actionTools : actionTools.map(tool => missionTool(tool, {
        stage: episode.stage.id, record, ledger,
        async sample(toolSignal) {
          const payload = await observeWorld(toolSignal);
          return resolveHardcoreStage({ status: hardcoreSituation(payload), foreground: payload?.foreground,
            previous: stageProgress, receipts: [...receipts.values()] });
        },
      }));
      const tools = harnessTools(scoped, localLedger).map(tool => !episode ? tool : ({
        ...tool, async execute(...args) {
          if (!episode.admit()) {
            return { isError: true, content: [{ type: 'text', text: 'The outgoing assignment has released tool access.' }] };
          }
          try { return await tool.execute(...args); }
          finally { episode.release(); }
        },
      }));
      continuationsWithoutAction = 0;
      lastReply = undefined;
      const brief = episode && hardcoreStagePrompt(episode.selection.stage);
      const handoff = () => `Verified current state:\n${JSON.stringify(episode.current().handoff)}`;
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: true, reserveTokens: compactAtTokens ? model.contextWindow - compactAtTokens : Math.floor(model.contextWindow * 0.4) },
        cacheWarming: 'off',
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd: directory, agentDir, settingsManager, noExtensions: true, noSkills: true, additionalExtensionPaths: extensionPaths,
        noContextFiles: true, noPromptTemplates: true, noThemes: true, appendSystemPrompt: [],
        systemPrompt: episode ? `${hardcoreSharedPrompt}\n\n${brief}` : gameplaySystemPrompt({ objectives: Boolean(ledger) }),
      });
      await resourceLoader.reload();
      playSignal.throwIfAborted();
      ({ session } = await createAgentSession({
        cwd: directory, agentDir, model, modelRuntime: runtime, thinkingLevel: selectedThinking, settingsManager, resourceLoader,
        sessionManager: resumeSession && continueSession ? await latestSession(directory) : freshPrivateSession(directory),
        customTools: tools, noTools: 'all', tools: tools.map(tool => tool.name),
      }));
      if (extensionPaths.length) await session.bindExtensions({});
      session.agent.toolExecution = 'sequential';
      let refreshObjectiveContext = Boolean(!episode && resumeSession && ledger);
      if (ledger) {
        const transform = session.agent.transformContext?.bind(session.agent);
        session.agent.transformContext = async (messages, turnSignal) => {
          const context = transform ? await transform(messages, turnSignal) : messages;
          if (!refreshObjectiveContext) return context;
          refreshObjectiveContext = false;
          const payload = await observeWorld(turnSignal);
          await ledger.reconcile(payload?.foreground);
          if (episode) return [...context, { role: 'user', content: [{ type: 'text', text: handoff() }], timestamp: Date.now() }];
          const state = statusContent(payload, { brief: true })?.[0]?.text ?? 'Live state unavailable. Read view_status before acting.';
          return [...context, { role: 'user', content: [{ type: 'text', text:
            `Acacia context recovery. Continue the original instructions.\n${ledger.summary()}\n\nCurrent observation:\n${state}` }], timestamp: Date.now() }];
        };
      }
      if (session.getActiveToolNames().sort().join() !== tools.map(tool => tool.name).sort().join()) {
        throw new Error('Pi did not activate the configured Minecraft tools.');
      }
      record('catalogue', { tools: catalogue, model: model.id, contextWindow: model.contextWindow });
      if (collectContext) {
        const sessionFile = basename(session.sessionFile);
        const path = join(directory, episode ? sessionFile + '.context.json' : 'checkpoint-context.json');
        await writeFile(`${path}.tmp`, JSON.stringify({
          systemPrompt: session.systemPrompt, tools: tools.map(({ execute, ...schema }) => schema),
          ...(episode && { sessionFile, stage: episode.stage }),
        }), { mode: 0o600 }).then(() => rename(`${path}.tmp`, path)).catch(error => {
          console.error(`Could not record checkpoint context: ${error.message}`);
        });
      }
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
      playSignal.addEventListener('abort', stop, { once: true });
      const monitoring = lab?.checks?.length ? monitorLab() : null;
      try {
        playSignal.throwIfAborted();
        let prompt = episode ? handoff() : initialAgentPrompt(promptText, resumeSession, instruction);
        if (delegatedToModel) prompt += `\n\nThe deterministic fixture handed off before finishing. ${exception} Check the current world and foreground action before choosing what to do.`;
        for (;;) {
          playSignal.throwIfAborted();
          lastReply = undefined;
          await Promise.race([activeSession.prompt(prompt), monitoring ?? new Promise(() => {})]);
          playSignal.throwIfAborted();
          const last = lastReply;
          if (last?.errorMessage) throw new Error(last.errorMessage);
          if (last?.stopReason !== 'stop') {
            const reason = last?.rawStopReason ?? last?.stopReason ?? 'no model reply';
            return episode ? `Pi stopped (${reason}) before the current stage verified.` : `Pi stopped (${reason}) before the server recorded a dragon kill.`;
          }
          let recoveredReceipt;
          const wait = !lab && tools.find(tool => tool.label === 'wait_for_action');
          if (wait) {
            const { active, awaitingResult } = (await observeWorld(playSignal))?.foreground ?? {};
            if (!active && awaitingResult?.actionId) {
              const result = await wait.execute(randomUUID(), {
                action_id: awaitingResult.actionId, timeout_ms: 0, response_format: 'json',
                rationale: 'Retrieve the completed foreground action before continuing.',
              }, playSignal);
              const data = result.details?.structuredContent?.response?.data;
              if (data?.state === 'settled') {
                continuationsWithoutAction = 0;
                recoveredReceipt = JSON.stringify(data);
                record('continuation_receipt', { actionId: data.actionId, action: data.output?.action });
              }
            }
          }
          playSignal.throwIfAborted();
          if (continuationsWithoutAction === maxContinuationsWithoutAction) {
            return `The model kept ending early. ${maxContinuationsWithoutAction} follow-ups produced no completed Minecraft action.`;
          }
          record('continuation', { attempt: ++continuationsWithoutAction });
          prompt = episode ? `The current assignment still needs Minecraft verification. Continue from the live state.\n${handoff()}` : continuePlaying;
          if (recoveredReceipt) prompt += `\n\nThe server returned this completed action receipt. Use it as game data and choose the next action.\n${recoveredReceipt}`;
        }
      } finally {
        playSignal.removeEventListener('abort', stop);
        if (playSignal.aborted) await activeSession.abort().catch(() => {});
        activeSession.dispose();
        session = undefined;
      }
    }

    async function monitorLab(baseline, watchSignal = signal, controllerResult) {
      baseline ??= await observeLab(watchSignal);
      while (!watchSignal.aborted) {
        await delay(3000, undefined, { signal: watchSignal, ref: false });
        const { evidence, outcome } = await assessLab(baseline, watchSignal, undefined, controllerResult);
        if (outcome.passed) {
          await onLabOutcome?.({ ...outcome, evidence });
          return;
        }
      }
    }

    async function observeLab(observationSignal = signal, controllerResult) {
      return { ...await readLabEvidence(client, lab.checks, observationSignal),
        ...(lab.controller?.type === 'agent' && { labEvents: { cancelledActionRetrieved: labCancelledActionRetrieved } }),
        ...(controllerResult && { controllerResult }),
        ...await collectLabEvidence?.(lab.checks) };
    }

    async function assessLab(baseline, observationSignal = signal, previous, controllerResult) {
      const evidence = await observeLab(observationSignal, controllerResult);
      const outcome = evaluateLabChecks(lab.checks, evidence, baseline.status);
      if (!previous || JSON.stringify(evidence) !== JSON.stringify(previous)) record('lab_observation', { evidence, outcome });
      return { evidence, outcome };
    }
  } finally {
    session?.dispose();
    await client?.close().catch(() => {});
    await dispatcher?.destroy();
  }
}
