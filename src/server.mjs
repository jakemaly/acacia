import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { readFileSync, statfsSync } from 'node:fs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { mineImage, recoverDragonWin, recoverRuns, startRun } from './run.mjs';
import { conversation, runId, savedRuns } from './history.mjs';
import { recoverInterruptedRecordings, serveRecording } from './recordings.mjs';
import { modelId, thinkingLevel } from './pi.mjs';
import { recoverCheckpoints } from './checkpoints.mjs';
import { labCheckpoints, labFixtures, resolveLabCheckpoint, validateLabChecks } from './labs.mjs';
import { deathReview, readReflection, recordedDeath, reflectDeath, writeReflection } from './primitives.mjs';
import { createModalBatchService } from './modal-batch-service.mjs';
import { modalArtifactStream, serveModalRecording, streamModalArtifact } from './modal-artifacts.mjs';
import { createLocalRunLauncher, newRunId } from './versioned-run.mjs';
import { proxyViewerHttp, proxyViewerUpgrade } from './modal-viewer.mjs';
import { readLocalBatchWin, recordLocalBatchWin, verifiedWinner } from './local-batch-win.mjs';
import { deterministicProfileForFixture } from './deterministic-progression.mjs';
import { readSavedPlayer } from './dragon-proof.mjs';
import { openLiveBudget } from './live-budget.mjs';

export async function assertResumableRun(root, run, { player = readSavedPlayer, death = recordedDeath } = {}) {
  if (!run?.hardcore || run.lab || !runId.test(run.id ?? '') || !['stopped', 'incomplete'].includes(run.state) || run.death) {
    throw new Error('This run cannot be resumed.');
  }
  const directory = join(root, run.id);
  const manifest = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  if (manifest.id !== run.id || manifest.hardcore !== true || await death(directory)) throw new Error('The saved run is not a living Hardcore world.');
  if (await recoverDragonWin(directory, manifest)) throw new Error('This world already has a verified dragon win.');
  const saved = await player(directory, manifest.bot ?? 'Acacia');
  if (!saved || !(saved.health > 0 && saved.health <= 20)) throw new Error('Minecraft did not confirm a living Survival player in the saved world.');
  return manifest.liveTrial;
}

export async function dashboard({ host, port, root, agentDir, viewerPort, gamePort, allowed, jar, inference,
  candidateImage, hardcore = false, stagedHardcore = false, checkCapacity = false, capacitySnapshot = null,
  capacityRequirements = runCapacityRequirements, diskReserveBytes = 16 * 1024 ** 3,
  verifyResume = assertResumableRun, reclaimMemory, capacityRetryMs = 15_000, compactServerHeap = false, liveBudgetPath,
  capacityMonitorMs = 15_000, reflect = reflectDeath, startLocal: suppliedStartLocal, modalService: suppliedModalService }) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const config = { host, root: await realpath(root), agentDir, viewerPort, gamePort, allowed, jar, inference, candidateImage, stagedHardcore, compactServerHeap };
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/dashboard.mjs', 'dashboard.mjs', 'text/javascript; charset=utf-8'],
    ['/assets/dark-theme-enabled.svg', 'assets/dark-theme-enabled.svg', 'image/svg+xml'],
  ].map(async ([route, file, type]) => [route, { body: await readFile(new URL(`../web/${file}`, import.meta.url)), type }])));
  const worlds = Array.from({ length: 3 }, (_, index) => ({ index }));
  let batchWin, batchDrain, liveBudget;
  let closing = false;
  let modalService = suppliedModalService, modalPromise;
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const startLocal = suppliedStartLocal ?? createLocalRunLauncher({ repo, root: config.root, start: startRun });
  async function getModalService() {
    if (modalService) return modalService;
    modalPromise ??= createModalBatchService({ root: config.root, repo, agentDir: config.agentDir });
    try { modalService = await modalPromise; return modalService; } catch (error) { modalPromise = undefined; throw error; }
  }
  const defaultMode = hardcore ? 'hardcore' : 'survival';
  const status = ({ run }) => ({ ...(run ? {
    defaultMode,
    id: run.id, seed: run.seed, state: run.state, detail: run.detail, hardcore: run.hardcore, profile: run.profile, parent: run.parent, death: run.death,
    restartStopped: run.reflection?.stopped === true || undefined,
    stage: run.stage, runtimeRestarts: run.runtimeRestarts, lab: run.lab, labOutcome: run.labOutcome,
    labStopReason: run.labStopReason, activity: run.activity ?? [], player: run.player,
    model: run.model ?? modelId, thinkingLevel, collectionSession: run.collectionSession, checkpoints: run.checkpointStatus?.(),
    decision: run.state === 'running' ? run.decision : undefined,
    viewer: run.state === 'running' && run.viewer ? `/api/viewer/${run.id}/` : null,
    spectator: run.state === 'running' ? run.spectator : null,
  } : { defaultMode, state: 'idle', activity: [], model: modelId, thinkingLevel }), batchWin, liveBudget: liveBudget?.summary() });
  const active = ({ run, review }) => Boolean(review) || ['starting', 'running', 'saving'].includes(run?.state);
  const viewerTarget = path => {
    const id = /^\/api\/viewer\/([a-f0-9]{12})\//.exec(path)?.[1];
    const world = worlds.find(world => id && world.run?.id === id && world.run.state === 'running');
    return world && { url: `http://127.0.0.1:${viewerPort + world.index}`, local: true };
  };

  function finishBatch(winner, index) {
    batchWin = { id: winner.id, world: index + 1 };
    batchDrain = Promise.allSettled([
      recordLocalBatchWin(config.root, winner, index).then(receipt => { batchWin = receipt; }),
      ...worlds.filter(world => world.run !== winner).map(async world => {
        const { run, review } = world;
        review?.controller.abort(new Error('Another world defeated the dragon.'));
        await run?.stop?.();
        await (review?.stop ?? review?.done);
      }),
    ]).then(results => {
      for (const result of results) if (result.status === 'rejected') console.error('Could not finish the local batch:', result.reason);
    });
  }

  function requireHeadroom() {
    if (!checkCapacity) return;
    const resourceRuns = worlds.filter(world => ['starting', 'running', 'saving'].includes(world.run?.state)).length;
    const startingRuns = worlds.filter(world => world.run?.state === 'starting').length;
    const snapshot = capacitySnapshot?.() ?? readCapacitySnapshot(config.root);
    const { minimumMemory, minimumDisk } = capacityRequirements(startingRuns, resourceRuns);
    if (!(snapshot.freeDiskBytes >= minimumDisk)) {
      throw new CapacityError(`Hermes needs ${(minimumDisk / 1024 ** 3).toFixed(1)} GiB free to start with ${resourceRuns + 1} active worlds; ${(diskReserveBytes / 1024 ** 3).toFixed(0)} GiB remains reserved for saves and recordings. ${snapshot.limitingDisk ?? "Run storage"} has ${(snapshot.freeDiskBytes / 1024 ** 3).toFixed(2)} GiB free.`);
    }
    if (!(snapshot.availableMemoryBytes >= minimumMemory)) {
      const error = new CapacityError(`Hermes needs ${(minimumMemory / 1024 ** 3).toFixed(1)} GiB of available memory for ${resourceRuns + 1} active worlds.`);
      if (worlds.filter(world => world.run?.state === 'running').length === 2 && resourceRuns === 2) {
        error.memoryDeficit = minimumMemory - snapshot.availableMemoryBytes;
      }
      throw error;
    }
  }

  let diskPressureStop = false;
  const capacityMonitor = checkCapacity && capacityMonitorMs > 0 ? setInterval(() => {
    if (closing || diskPressureStop) return;
    let snapshot;
    try { snapshot = capacitySnapshot?.() ?? readCapacitySnapshot(config.root); }
    catch (error) {
      console.error(`[capacity] Could not read disk headroom: ${error.message}`);
      snapshot = { freeDiskBytes: 0 };
    }
    if (snapshot.freeDiskBytes >= diskReserveBytes) return;
    diskPressureStop = true;
    const detail = `Stopped to preserve the ${(diskReserveBytes / 1024 ** 3).toFixed(0)} GiB disk reserve (currently ${(snapshot.freeDiskBytes / 1024 ** 3).toFixed(1)} GiB free).`;
    console.error(`[capacity] ${detail}`);
    for (const world of worlds) if (active(world)) {
      const stopping = world.run?.stop?.(new Error(detail));
      if (stopping) void stopping.catch(error => console.error(`[capacity] Could not stop world ${world.index + 1}: ${error.message}`));
    }
  }, capacityMonitorMs).unref() : undefined;

  function begin(world, { hardcore, parent, collect = false, lab, resumeId, savedTrial }) {
    if (!lab) {
      if (batchWin) throw new Error('The local batch has already defeated the dragon.');
      if (liveBudget && !hardcore) throw new Error('Only Hardcore runs are allowed during a live campaign.');
      if (savedTrial !== undefined && !liveBudget) throw new Error('Resuming a trial requires its live budget.');
      requireHeadroom();
    }
    const id = resumeId ?? newRunId();
    const liveTrial = lab ? undefined : liveBudget?.admit(id, Boolean(resumeId), savedTrial);
    if (liveBudget?.held) for (const sibling of worlds) sibling.review?.retryDelay?.abort();
    if (!parent && !lab && !resumeId) world.collection = collect ? { id: newRunId() } : undefined;
    const started = (lab ? startRun : startLocal)({ ...config, id, hardcore, parent, liveTrial, resume: Boolean(resumeId), slot: world.index,
      viewerPort: viewerPort + world.index, viewerHost: '127.0.0.1', viewerPrefix: `/api/viewer/${id}`,
      gamePort: gamePort + world.index, collection: lab ? undefined : world.collection, recoverRuntime: hardcore && !lab, lab });
    world.run = started;
    const cancelDeadline = !lab && liveBudget?.enforceDeadline(started);
    started.done.then(() => {
      if (batchWin || closing) return;
      if (verifiedWinner(started)) finishBatch(started, world.index);
      else if (!started.lab && started.state === 'dead' && started.hardcore) {
        for (const sibling of worlds) sibling.review?.retryDelay?.abort();
        schedule(world, started);
      }
    }).catch(error => {
      started.state = 'incomplete';
      started.detail = error.message;
      console.error(error);
    }).finally(cancelDeadline);
  }

  function schedule(world, ended) {
    if (world.run !== ended || batchWin || closing || liveBudget?.held) return;
    const previousDetail = ended.detail;
    const directory = join(config.root, ended.id);
    const controller = new AbortController();
    const review = world.review = { controller };
    ended.state = 'reflecting';
    review.done = (async () => {
      let reflection = await readReflection(directory);
      if (!reflection && !liveBudget) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
        try {
          reflection = deathReview(await reflect({ directory, death: ended.death, agentDir, signal, inference }));
        } catch (error) {
          if (controller.signal.aborted) return;
          reflection = { error: String(error?.message ?? error) };
        }
        if (controller.signal.aborted) return;
        await writeReflection(directory, reflection);
      }
      if (reflection?.stopped) return;
      let memoryWaits = 0, attemptedReclaim = false;
      while (!controller.signal.aborted && !closing && !batchWin && !liveBudget?.held) {
        try {
          begin(world, { hardcore: ended.hardcore, parent: ended.id });
          return;
        } catch (error) {
          if (!(error instanceof CapacityError)) throw error;
          ended.detail = `Waiting to restart. ${error.message}`;
          memoryWaits = error.memoryDeficit > 0 ? memoryWaits + 1 : 0;
          if (reclaimMemory && !attemptedReclaim && memoryWaits >= 5) {
            attemptedReclaim = true;
            memoryWaits = 0;
            try {
              attemptedReclaim = await reclaimMemory(error.memoryDeficit) !== false;
              if (attemptedReclaim) continue;
            } catch (failure) { console.warn('[capacity] Dashboard reclaim failed:', failure.code); }
          }
          review.retryDelay = new AbortController();
          const signal = AbortSignal.any([controller.signal, review.retryDelay.signal]);
          const retryMs = liveBudget ? Math.min(capacityRetryMs, liveBudget.remainingMs) : capacityRetryMs;
          await delay(retryMs, undefined, { signal }).catch(() => {});
          review.retryDelay = undefined;
        }
      }
    })().catch(error => {
      ended.detail = `Reflection could not continue: ${error.message}`;
      console.error(error);
    }).finally(() => {
      if (world.run === ended && ended.state === 'reflecting') {
        if (liveBudget?.held || review.stop) ended.detail = previousDetail;
        ended.state = 'dead';
      }
      if (!review.stop) world.review = undefined;
    });
  }

  const server = createServer(async (request, response) => {
    const json = (statusCode, value) => {
      response.writeHead(statusCode, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    const origin = `http://${host}:${server.address().port}`;
    const port = server.address().port;
    const hostHeader = request.headers.host;
    const forwardedHosts = ['localhost', '127.0.0.1', '[::1]'];
    const forwardedHost = forwardedHosts.some(name => hostHeader === `${name}:${port}`);
    const forwardedOrigin = forwardedHosts.some(name => request.headers.origin === `http://${name}:${port}`);
    if (!allowed.has(request.socket.remoteAddress) ||
        (hostHeader !== new URL(origin).host && !forwardedHost)) {
      return json(403, { error: 'Dashboard access is restricted.' });
    }
    const url = new URL(request.url, origin);
    const slot = url.searchParams.get('slot') ?? '0';
    const world = /^[0-2]$/.test(slot) ? worlds[Number(slot)] : undefined;
    if (url.pathname.startsWith('/api/viewer/')) {
      if (!['GET', 'HEAD', 'POST'].includes(request.method)) return json(405, { error: 'Method unavailable.' });
      const target = viewerTarget(url.pathname);
      if (!target) return json(404, { error: 'Viewer unavailable.' });
      return proxyViewerHttp(target, request, response);
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const asset = assets.get(request.url);
      if (asset) {
        response.writeHead(200, {
          'content-type': asset.type, 'cache-control': 'no-store',
          'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
        });
        return response.end(asset.body);
      }
      if (request.url === '/favicon.ico') return response.writeHead(204).end();
      if (url.pathname === '/api/run') return world ? json(200, status(world)) : json(400, { error: 'Invalid world slot.' });
      if (url.pathname === '/api/worlds') return json(200, worlds.map(status));
      try {
        if (url.pathname === '/api/runs') {
          const runs = await savedRuns(config.root);
          return json(200, runs.map(saved => {
            const live = worlds.find(world => world.run?.id === saved.id && active(world));
            return live ? { ...saved, ...status(live) } : saved;
          }));
        }
        if (url.pathname === '/api/lab') {
          const [fixtures, checkpoints] = await Promise.all([labFixtures(), labCheckpoints(config.root)]);
          return json(200, { fixtures: fixtures.map(({ id, name, description, version, timeLimitMs, requiredBuild }) => ({
            id, name, description, version, timeLimitMs, requiredBuild,
          })),
            checkpoints: checkpoints.map(({ path: _path, ...checkpoint }) => checkpoint),
            candidateAvailable: Boolean(config.candidateImage), defaultBuild: mineImage });
        }
        if (url.pathname === '/api/modal/artifacts' || url.pathname === '/api/modal/artifact') {
          const id = url.searchParams.get('id');
          if (!runId.test(id ?? '')) return json(400, { error: 'Invalid run ID.' });
          const manifest = await readFile(join(config.root, id, 'run.json'), 'utf8').then(JSON.parse);
          if (!manifest.modal?.runKey) return json(404, { error: 'Remote artifacts unavailable.' });
          const service = await getModalService();
          const identity = { runKey: manifest.modal.runKey, runId: id };
          if (url.pathname === '/api/modal/artifacts') return json(200, await service.control({ command: 'artifact-list', ...identity }));
          if (request.method === 'HEAD') return json(405, { error: 'Use GET to download artifacts.' });
          const kind = url.searchParams.get('kind');
          if (kind === 'world' && ['starting', 'running', 'saving'].includes(service.getRun(id)?.state)) {
            return json(409, { error: 'Stop the run before downloading its world.' });
          }
          const python = await service.getPython();
          return streamModalArtifact(identity, kind, response,
            { stream: args => modalArtifactStream(args, { python, script: join(repo, 'deploy/modal_control.py') }) });
        }
        if (url.pathname === '/api/recording') {
          const id = url.searchParams.get('id');
          if (!runId.test(id ?? '')) return json(400, { error: 'Invalid run ID.' });
          const manifest = await readFile(join(config.root, id, 'run.json'), 'utf8').then(JSON.parse, error => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (manifest?.modal?.runKey) {
            const service = await getModalService();
            const python = await service.getPython();
            return await serveModalRecording({ runId: id, runKey: manifest.modal.runKey,
              ...(url.searchParams.has('segment') && { segment: url.searchParams.get('segment') }) }, request, response,
            { stat: service.control, stream: args => modalArtifactStream(args, { python, script: join(repo, 'deploy/modal_control.py') }) });
          }
          return await serveRecording(config.root, id, request, response, url.searchParams.get('segment') ?? undefined);
        }
        if (url.pathname === '/api/conversation') {
          const id = url.searchParams.get('id');
          const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
          if (!runId.test(id) || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) {
            return json(400, { error: 'Invalid conversation request.' });
          }
          return json(200, await conversation(join(config.root, id), before));
        }
      } catch (error) {
        if (error.code === 'ENOENT') return json(404, { error: 'Run unavailable.' });
        console.error(error);
        return json(500, { error: 'Could not read saved run data.' });
      }
    }
    if (request.method === 'POST' && (request.headers.origin === origin || forwardedOrigin)) {
      if (!world) return json(400, { error: 'Invalid world slot.' });
      const { run } = world;
      if (url.pathname === '/api/start') {
        if (closing || active(world)) return json(409, { error: 'A run is already active.' });
        const mode = url.searchParams.get('mode') ?? defaultMode;
        if (mode !== 'hardcore' && mode !== 'survival') return json(400, { error: 'Select Survival or Hardcore.' });
        const selectedHardcore = mode === 'hardcore';
        try {
          begin(world, { hardcore: selectedHardcore, collect: url.searchParams.get('collect') === '1' });
        } catch (error) {
          return json(409, { error: error.message });
        }
        return json(202, status(world));
      }
      if (url.pathname === '/api/resume') {
        if (closing || active(world)) return json(409, { error: 'A run is already active.' });
        try {
          const savedTrial = await verifyResume(config.root, run);
          if (closing || active(world) || world.run !== run) throw new Error('The world changed while it was being checked.');
          begin(world, { hardcore: true, resumeId: run.id, parent: run.parent, savedTrial });
        } catch (error) { return json(409, { error: error.message }); }
        return json(202, status(world));
      }
      if (url.pathname === '/api/lab/start') {
        if (closing || active(world)) return json(409, { error: 'A run is already active.' });
        let input;
        try {
          input = await readJsonBody(request);
        } catch (error) {
          return json(400, { error: error.message });
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) return json(400, { error: 'Choose a fixture or checkpoint.' });
        const build = input.build ?? 'current';
        if (build !== 'current' && build !== 'candidate') return json(400, { error: 'Choose the current or candidate build.' });
        if (build === 'candidate' && !config.candidateImage) return json(400, { error: 'No candidate image is configured.' });
        const image = build === 'candidate' ? config.candidateImage : mineImage;
        const candidateImage = build === 'candidate';
        const timeLimitMs = input.timeLimitMs ?? (input.fixtureId ? undefined : 5 * 60_000);
        if (timeLimitMs !== undefined && (!Number.isSafeInteger(timeLimitMs) || timeLimitMs < 30_000 || timeLimitMs > 1_200_000)) {
          return json(400, { error: 'Set a time limit between 30 seconds and 20 minutes.' });
        }
        if (input.fixtureId) {
          let fixture = (await labFixtures()).find(item => item.id === input.fixtureId);
          if (!fixture) return json(404, { error: 'Fixture unavailable.' });
          if (fixture.requiredBuild && build !== fixture.requiredBuild) {
            return json(400, { error: `${fixture.name} requires the ${fixture.requiredBuild} build.` });
          }
          if (input.controller !== undefined) {
            if (!['deterministic', 'hybrid'].includes(input.controller) || !deterministicProfileForFixture(fixture)) {
              return json(400, { error: 'This fixture does not support that controller.' });
            }
            fixture = { ...fixture, controller: { ...fixture.controller, type: input.controller } };
          }
          const limit = timeLimitMs ?? fixture.timeLimitMs;
          const summary = { type: 'fixture', fixtureId: fixture.id, fixtureName: fixture.name,
            fixtureVersion: fixture.version, build, timeLimitMs: limit, ...(input.controller && { controller: input.controller }) };
          if (closing || active(world)) return json(409, { error: 'A run is already active.' });
          begin(world, { lab: { type: 'fixture', fixture, summary, image, candidateImage, timeLimitMs: limit } });
          return json(202, status(world));
        }
        if (input.checkpointId) {
          const checkpoints = await labCheckpoints(config.root);
          const checkpoint = resolveLabCheckpoint(config.root, input.checkpointId, checkpoints);
          if (!checkpoint) return json(404, { error: 'Checkpoint unavailable.' });
          const metadata = JSON.parse(await readFile(join(checkpoint.path, 'checkpoint.json'), 'utf8'));
          const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
          if (!metadata.context && !instruction) return json(400, { error: 'This checkpoint has no conversation. Enter a task to replay it.' });
          if (instruction.length > 2000) return json(400, { error: 'Keep the replay instruction under 2,000 characters.' });
          let checks;
          try {
            checks = validateLabChecks(input.checks ?? []);
          } catch (error) {
            return json(400, { error: error.message });
          }
          const limit = timeLimitMs ?? 5 * 60_000;
          const summary = { type: 'checkpoint', checkpointId: checkpoint.id, sourceRun: checkpoint.run,
            context: Boolean(metadata.context), contextAgeMs: metadata.contextAgeMs, instruction, checks, build, timeLimitMs: limit };
          if (closing || active(world)) return json(409, { error: 'A run is already active.' });
          begin(world, { lab: { type: 'checkpoint', checkpoint: { ...checkpoint, metadata }, summary,
            image, candidateImage, timeLimitMs: limit, instruction, checks } });
          return json(202, status(world));
        }
        return json(400, { error: 'Choose a fixture or checkpoint.' });
      }
      if (url.pathname === '/api/stop') {
        if (world.review) {
          const ended = run;
          const pending = world.review;
          pending.controller.abort(new Error('Stopped by operator.'));
          pending.stop ??= pending.done.then(async () => {
            const directory = join(config.root, ended.id);
            const reflection = { ...await readReflection(directory), stopped: true };
            await writeReflection(directory, reflection);
            ended.reflection = reflection;
            world.review = undefined;
          });
          await pending.stop.catch(error => {
            ended.detail = `Could not record stop: ${error.message}`;
            world.review = undefined;
            console.error(error);
          });
        } else if (active(world)) {
          void run.stop().catch(() => {});
        }
        return json(202, status(world));
      }
    }
    return json(404, { error: 'Route unavailable.' });
  });
  server.on('upgrade', (request, socket, head) => {
    const origin = `http://${host}:${server.address().port}`;
    const allowedHost = [new URL(origin).host, `localhost:${server.address().port}`, `127.0.0.1:${server.address().port}`, `[::1]:${server.address().port}`];
    const allowedOrigin = allowedHost.map(value => `http://${value}`);
    const target = viewerTarget(new URL(request.url, origin).pathname);
    if (!target || !allowed.has(request.socket.remoteAddress) || !allowedHost.includes(request.headers.host) ||
        (request.headers.origin && !allowedOrigin.includes(request.headers.origin))) return socket.destroy();
    proxyViewerUpgrade(target, request, socket, head);
  });
  const lock = createSocket(client => client.destroy());
  const lockPath = `\0mine-ai-${createHash('sha256').update(config.root).digest('hex')}`;
  await new Promise((ready, reject) => lock.once('error', reject).listen(lockPath, ready));
  try {
    if (liveBudgetPath !== undefined) liveBudget = openLiveBudget(liveBudgetPath);
    batchWin = await readLocalBatchWin(config.root);
    await recoverRuns(config.root);
    await recoverInterruptedRecordings(config.root);
    const saved = (await savedRuns(config.root)).filter(run => !run.modal);
    for (const world of worlds) {
      const run = world.run = saved.find(run => (run.slot ?? 0) === world.index);
      if (run?.hardcore && !['won', 'dead'].includes(run.state)) {
        const directory = join(config.root, run.id);
        const manifest = await readFile(join(directory, 'run.json'), 'utf8').then(JSON.parse).catch(() => null);
        const proof = await recoverDragonWin(directory, manifest).catch(() => null);
        if (proof) Object.assign(run, { state: 'won', detail: proof });
        if (run.state === 'incomplete' && run.interrupted) {
          const death = await recordedDeath(directory).catch(error => {
            console.error(`Could not recover death evidence for ${run.id}: ${error.message}`);
            return null;
          });
          if (death) Object.assign(run, { state: 'dead', death, detail: death.cause ?? 'Minecraft recorded Acacia’s death.' });
        }
      }
      await recoverCheckpoints(config.root, run).catch(error => {
        console.error(`Could not recover checkpoints: ${error.message}`);
      });
    }
    const winner = worlds.find(world => verifiedWinner(world.run));
    if (!batchWin && winner) {
      finishBatch(winner.run, winner.index);
      await batchDrain;
    }
    await new Promise((ready, reject) => server.once('error', reject).listen(port, host, ready));
    for (const world of worlds) {
      const { run } = world;
      if (!batchWin && !liveBudget?.held && !run?.lab && run?.hardcore && run.state === 'dead' &&
          !(await readReflection(join(config.root, run.id)))?.stopped) {
        if (run.collectionSession) world.collection = { id: run.collectionSession, runtime: run.runtime };
        schedule(world, run);
      }
    }
  } catch (error) {
    lock.close();
    throw error;
  }
  return {
    port: server.address().port,
    async close() {
      closing = true;
      const closed = new Promise(ready => server.close(ready));
      await Promise.all(worlds.map(async world => {
        const { run, review } = world;
        if (review) {
          review.controller.abort(new Error('Harness service shut down.'));
          await (review.stop ?? review.done);
        } else if (active(world)) await run.stop(liveBudget && !run.lab ? undefined : new Error('Harness service shut down.')).catch(() => {});
      }));
      if (capacityMonitor) clearInterval(capacityMonitor);
      await batchDrain;
      await modalService?.close();
      await closed;
      await new Promise(ready => lock.close(ready));
    },
  };
}

function readCapacitySnapshot(root) {
  const availableKiB = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]);
  const disk = statfsSync(root);
  return { availableMemoryBytes: availableKiB * 1024, freeDiskBytes: disk.bavail * disk.bsize };
}

export function runCapacityRequirements(startingRuns, activeRuns = startingRuns) {
  if (!Number.isInteger(startingRuns) || startingRuns < 0 || startingRuns > 3 ||
      !Number.isInteger(activeRuns) || activeRuns < 0 || activeRuns > 3) throw new RangeError('Invalid world count.');
  const gib = 1024 ** 3;
  return {
    minimumMemory: (8 + 1.5 * (startingRuns + 1)) * gib,
    minimumDisk: (16 + 2 * (activeRuns + 1)) * gib,
  };
}

class CapacityError extends Error {}

if (import.meta.main) {
  process.umask(0o077);
  const host = process.env.MINECRAFT_HOST ?? '127.0.0.1';
  const app = await dashboard({
    host, port: Number(process.env.MINECRAFT_PORT ?? 2718),
    viewerPort: Number(process.env.MINECRAFT_VIEWER_PORT ?? 3000),
    gamePort: Number(process.env.MINECRAFT_GAME_PORT ?? 25566),
    allowed: new Set([host, '127.0.0.1', process.env.MINECRAFT_CLIENT_TAILSCALE_IP].filter(Boolean)),
    root: resolve(process.env.MINECRAFT_RUNS ?? join(homedir(), '.local/share/mine-ai')),
    agentDir: resolve(process.env.PI_AGENT_DIR ?? join(homedir(), '.local/share/minecraft-agent/pi')),
    jar: process.env.MINECRAFT_SERVER_JAR,
    checkCapacity: true,
    hardcore: process.env.MINECRAFT_HARDCORE === '1',
    stagedHardcore: process.env.MINECRAFT_STAGED_HARDCORE === '1',
    liveBudgetPath: process.env.ACACIA_LIVE_BUDGET,
    candidateImage: process.env.MINE_AI_CANDIDATE_IMAGE,
  });
  console.log(`Dashboard at http://${host}:${app.port}`);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void app.close(); });
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('Lab request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Send valid JSON to start a lab run.');
  }
}
