import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, appendFileSync, createWriteStream } from 'node:fs';
import { access, link, lstat, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Agent, fetch } from 'undici';
import { finishDuskTrial } from './dusk-dispatch.mjs';
import { stagePromptDigest } from './hardcore-stages.mjs';
import { play, modelId, thinkingLevel } from './pi.mjs';
import { createCheckpointCollector, restoreCheckpoint } from './checkpoints.mjs';
import { defaultPrimitives, minePolicy, recordedDeath } from './primitives.mjs';
import { createRunNetwork } from './docker-network.mjs';
import { createRecordingCamera } from './recording-camera.mjs';
import { dragonEvidenceFile, readDragonFight, readSavedEndPlayer, readSavedPlayer, recoverSavedFightProof, savedFightProof } from './dragon-proof.mjs';

import { savedJavaDeath } from './server-death.mjs';

const docker = promisify(execFile).bind(null, 'docker');
const serverImage = 'eclipse-temurin:21-jre@sha256:a80c51f2d09a3e7e00d521f1c817bbceb6b3be94109b4a784d46078099882dda';
export const livePolicies = Object.freeze(['control', 'dusk-v1', 'dusk-v2']);
export const mineImage = 'minecraft-mine-ai:acacia-fork-compat';
const revision = 'de4fef3260424d973bf81d0eaa15ff1a2f73ecff';
const forkRepository = 'https://github.com/jakemaly/mine-ai-mcp';
const forkCommit = '396b021b443ea009bea696fa185489d06bb95ce0';
const jarHash = '4707d00eb834b446575d89a61a11b5d548d8c001';
const bot = 'Acacia';
const advancement = 'minecraft:end/kill_dragon';
const owner = root => `minecraft-mine-ai=${root}`;
const runtimeRecoveryWindow = 10 * 60_000;
const runtimeRecoveryLimit = 2;
const runtimeFailureCodes = new Set(['RUNTIME_UNRESPONSIVE', 'RUNTIME_EXITED']);

export async function configureJavaWatchdog(world) {
  const path = join(world, 'server.properties');
  const settings = await readFile(path, 'utf8');
  const line = /^max-tick-time=[^\r\n]*/gm;
  const timeout = 'max-tick-time=180000';
  const newline = settings.includes('\r\n') ? '\r\n' : '\n';
  const updated = line.test(settings) ? settings.replace(line, timeout)
    : [settings, settings.endsWith('\n') || !settings ? '' : newline, timeout, newline].join('');
  if (updated === settings) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, updated, { mode: (await lstat(path)).mode & 0o777, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function minecraftConnectionWatchdog() {
  let missingSince;
  return (connected, now) => {
    if (connected) {
      missingSince = undefined;
      return;
    }
    missingSince ??= now;
    if (now - missingSince < 45_000) return;
    return { code: 'MINECRAFT_DISCONNECTED', message: 'Mine AI lost its Minecraft connection for at least 45 seconds.',
      observedAt: new Date().toISOString() };
  };
}

const exec = promisify(execFile);
const buildScript = fileURLToPath(new URL('../deploy/build-bot-image.sh', import.meta.url));

export async function inspectGameImage(image, { inspect = docker, build = signal => exec('bash', [buildScript, '--ensure'], {
  timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, signal,
}), signal, onBuild = () => {} } = {}) {
  try {
    return await inspect(['image', 'inspect', image], { timeout: 10_000, signal });
  } catch (error) {
    if (image !== mineImage || !/no such image:/i.test(String(error.stderr ?? ''))) throw error;
    signal?.throwIfAborted();
    onBuild();
    try {
      await build(signal);
    } catch (failure) {
      if (signal?.aborted) signal.throwIfAborted();
      const detail = String(failure.stderr || failure.message).trim().slice(-3000);
      throw new Error(`Could not rebuild the missing Minecraft image: ${detail}`, { cause: failure });
    }
    signal?.throwIfAborted();
    return inspect(['image', 'inspect', image], { timeout: 10_000, signal });
  }
}

export async function recoverRuns(root) {
  const selector = ['--filter', `label=${owner(root)}`, '--quiet'];
  const containers = (await docker(['ps', '-a', ...selector], { timeout: 15_000 })).stdout.trim().split(/\s+/).filter(Boolean);
  if (containers.length) await docker(['stop', '-t', '20', ...containers], { timeout: 30_000 });
  const networks = (await docker(['network', 'ls', ...selector], { timeout: 15_000 })).stdout.trim().split(/\s+/).filter(Boolean);
  if (networks.length) await docker(['network', 'rm', ...networks], { timeout: 15_000 });
}

export function dragonAdvancement(log, username = bot) {
  return log.match(new RegExp(
    String.raw`^\[\d{2}:\d{2}:\d{2}\] \[Server thread/INFO\]: ${RegExp.escape(username)} has made the advancement \[Free the End\]\r?$`,
    'm',
  ))?.[0].trimEnd() ?? null;
}

export async function recoverDragonWin(directory, manifest) {
  function readLog(name) {
    return readFile(join(directory, name), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
  }
  const proof = manifest?.stagedHardcore === true
    ? await recoverSavedFightProof(directory, manifest)
    : dragonAdvancement(await readLog('server.log'), manifest?.bot)
      ?? dragonAdvancement(await readLog('server/logs/latest.log'), manifest?.bot)
      ?? await recoverSavedFightProof(directory, manifest);
  if (proof && manifest?.hardcore && await recordedDeath(directory)) return null;
  return proof;
}

export async function clearStaleRunSockets(directory, sockets) {
  await Promise.all(['mcp', 'viewer', 'game'].flatMap(name => [directory, sockets]
    .map(path => rm(join(path, `${name}.sock`), { force: true }))));
}

export function createLabEvidenceCollector({ id, serverOutput, write, waitFor, serverExit }) {
  let sample = 0;
  return async checks => {
    const items = [...new Set(checks.filter(check => check.kind === 'inventoryOrNearbyAtLeast').map(check => check.item))];
    if (!items.length) return {};
    const itemChecks = checks.filter(check => check.kind === 'inventoryOrNearbyAtLeast');
    const firstLine = serverOutput.length;
    const marker = `LAB_ITEMS_${id}_${++sample}`;
    write(`/say ${marker}_BEGIN\n/scoreboard objectives add acacialab dummy\n`);
    for (const item of items) {
      const center = itemChecks.find(check => check.item === item)?.center;
      const radius = center?.radius ?? 4;
      const selector = `@e[type=minecraft:item,nbt={Item:{id:"minecraft:${item}"}},distance=..${radius}]`;
      write('/scoreboard players set #total acacialab 0\n');
      const origin = center
        ? `/execute in ${center.dimension} positioned ${center.x} ${center.y} ${center.z}`
        : '/execute at Acacia';
      write(`${origin} as ${selector} store result score @s acacialab run data get entity @s Item.Count\n`);
      write(`${origin} as ${selector} run scoreboard players operation #total acacialab += @s acacialab\n`);
      write('/scoreboard players get #total acacialab\n');
    }
    write(`/say ${marker}_END\n`);
    await waitFor(() => serverOutput.some(line => line.includes(`${marker}_END`)), serverExit);
    const segment = serverOutput.slice(firstLine).join('\n');
    const values = [...segment.matchAll(/#total has (\d+) \[acacialab\]/g)].map(match => Number(match[1]));
    return { groundItems: Object.fromEntries(items.map((item, index) => [item, values[index] ?? 0])) };
  };
}

async function verifiedJar(root, path, signal) {
  const check = async file => {
    const hash = createHash('sha1');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    if (hash.digest('hex') !== jarHash) throw new Error('Minecraft server JAR checksum mismatch.');
  };
  try {
    await check(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const response = await fetch(`https://piston-data.mojang.com/v1/objects/${jarHash}/server.jar`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    });
    if (!response.ok) throw new Error(`Minecraft server download failed (HTTP ${response.status}).`);
    const temporary = join(root, `server-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, response.body, { mode: 0o600, signal });
      await check(temporary);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

function forward(host, port, path, allowed) {
  const clients = new Set();
  const server = createServer(client => {
    if (!allowed.has(client.remoteAddress)) return client.destroy();
    clients.add(client);
    const upstream = connect(path);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => { clients.delete(client); upstream.destroy(); });
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(() => {
      for (const client of clients) client.destroy();
      server.close();
    }));
  });
}

export function startRun(config) {
  const id = config.id ?? randomUUID().replaceAll('-', '').slice(0, 12);
  if (!/^[a-f0-9]{12}$/.test(id)) throw new Error('Invalid run ID.');
  const setupFixture = config.lab?.fixture ?? config.setupFixture;
  let seed = setupFixture?.seed ?? config.lab?.checkpoint?.metadata?.runtime?.seed ?? randomBytes(8).readBigInt64BE().toString();
  const directory = join(config.root, id);
  const hardcore = config.lab?.checkpoint
    ? config.lab.checkpoint.metadata?.runtime?.hardcore === true : config.hardcore === true;
  let stagedHardcore = hardcore && config.stagedHardcore === true && !config.lab;
  const fixtureCover = config.lab?.fixture?.coverWhenExposed;
  const profile = typeof fixtureCover === 'boolean'
    ? { ...defaultPrimitives, coverWhenExposed: fixtureCover } : defaultPrimitives;
  const sockets = join(directory, 'io');
  const serverName = `mineai-${id}-server`;
  const mineName = `mineai-${id}-bot`;
  const network = `mineai-${id}`;
  const lifecycle = new AbortController();
  const operatorStop = new Error('Stopped by operator.');
  const collector = config.collection && createCheckpointCollector({
    root: config.root, run: directory, id, session: config.collection.id, collection: config.collection, bot,
  });
  const run = {
    id, seed, hardcore, profile, parent: config.parent, lab: config.lab?.summary, state: 'starting', activity: [], detail: null,
    model: config.modelId ?? modelId,
    collectionSession: config.collection?.id,
    checkpointStatus: collector?.status,
    viewer: `http://${config.viewerHost ?? config.host}:${config.viewerPort}/`, spectator: `${config.host}:${config.gamePort}`,
    stop(reason = operatorStop) {
      if (config.lab) run.labStopReason = 'operator_stop';
      lifecycle.abort(reason);
      return run.done;
    },
  };
  run.done = executeAttempts();
  return run;

  async function executeAttempts() {
    let resume = config.resume === true;
    const retries = [];
    function canRecover() {
      const now = performance.now();
      while (retries.length && now - retries[0] >= runtimeRecoveryWindow) retries.shift();
      return config.recoverRuntime === true && hardcore && !config.lab && !lifecycle.signal.aborted && retries.length < runtimeRecoveryLimit;
    }
    try {
      for (;;) {
        if (!await execute(resume, canRecover) || lifecycle.signal.aborted) return;
        retries.push(performance.now());
        resume = true;
        run.state = 'starting';
        run.detail = 'Reconnecting Acacia to the saved world.';
        run.decision = undefined;
        run.runtimeRestarts = (run.runtimeRestarts ?? 0) + 1;
      }
    } finally {
      await collector?.finish(hardcore ? run.death : undefined);
    }
  }

  async function execute(resume, canRecover) {
    const abort = new AbortController();
    const signal = AbortSignal.any([lifecycle.signal, abort.signal]);
    let error;
    const fail = failure => {
      error ??= failure.message;
      abort.abort(failure);
    };
    const record = (type, payload) => {
      const event = { time: new Date().toISOString(), type, ...payload };
      try {
        appendFileSync(join(directory, 'activity.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 });
        if (type === 'action_progress') {
          run.activity = [...run.activity.filter(previous => previous.type !== type || previous.id !== event.id).slice(-79), event];
        } else if (type !== 'catalogue') {
          run.activity = [...run.activity.slice(-79), event];
        }
        if (type === 'stage_entered') {
          run.stage = payload.stage;
          run.decision = undefined;
        }
        if (payload.decision) run.decision = payload.decision;
      } catch (failure) {
        fail(new Error(`Could not record run activity: ${failure.message}`));
      }
    };
    const world = join(directory, 'server');
    const data = join(directory, 'bot');
    const recording = resume
      ? join(directory, 'recording', 'segments', randomUUID().replaceAll('-', '').slice(0, 12))
      : join(directory, 'recording');
    if (resume) run.recordingSegment = recording.slice(directory.length + 1);
    const forwards = [];
    const label = owner(config.root);
    const common = [
      '--rm', '--pull=never', '--init', '--user', `${process.getuid()}:${process.getgid()}`,
      '--label', label, '--network', network, '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    ];
    let server, serverExit, mineExit, agent, networkCreated, hasManifest, proof, stopped = false, savedManifest;
    let ready = false;
    let savedWorld = false, stoppingJava = false, resourcesReleased = true;
    let death, runtimeFailure, resumeEligible;
    let runtimeFailurePending = false, agentSettled = true;
    let survivalStarted = false;
    let fightBaseline, pendingDragonSave, savedFight = false, nextFightProbe = 0;
    const agentAbort = new AbortController();
    const checks = config.lab?.fixture?.checks ?? config.lab?.checks ?? [];
    const requireSavedFight = checks.some(check => check.kind === 'savedDragonFight');
    const labChecksVictory = requireSavedFight || checks.some(check => check.kind === 'serverDragonKill');
    let finish;
    const terminal = new Promise(resolve => { finish = resolve; });
    const prompt = new URL(hardcore ? '../deploy/hardcore.txt' : '../deploy/prompt.txt', import.meta.url);
    const fightFile = join(directory, dragonEvidenceFile);
    const readFight = () => readDragonFight(directory).catch(() => null);
    async function writeFight(evidence) {
      await writeFile(fightFile + '.tmp', JSON.stringify(evidence), { mode: 0o600 });
      await rename(fightFile + '.tmp', fightFile);
    }
    function acceptProof(value, type) {
      if (proof || death) return;
      proof = value;
      record(type, { evidence: value, ...(type === 'advancement' && { advancement }) });
      if (labChecksVictory) return;
      finish(value);
      abort.abort();
    }
    function observeDragonAdvancement(evidence) {
      if (!stagedHardcore) {
        acceptProof(evidence, 'advancement');
      } else if (!pendingDragonSave && !proof && !death) {
        pendingDragonSave = performance.now();
        run.detail = 'Dragon defeated. Waiting for Minecraft to save the exit portal.';
        record('advancement', { evidence, advancement });
        agentAbort.abort(new Error('Minecraft awarded Free the End.'));
      }
    }
    async function checkFight(player) {
      if (savedFight || (proof && !requireSavedFight) || death || !fightBaseline || !player) return;
      const after = await readFight();
      const evidence = { runId: id, before: fightBaseline, after, player };
      const verifier = savedFightProof(id, seed, evidence, after);
      if (!verifier || death) return;
      await writeFight(evidence);
      savedFight = true;
      if (proof) record('dragon_fight_verified', { evidence: verifier });
      else acceptProof(verifier, 'dragon_fight_verified');
    }
    try {
      if (resume) {
        try {
          savedManifest = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
          await access(join(world, 'world', 'level.dat'));
        } catch (failure) {
          throw new Error(`Cannot resume the saved world: ${failure.message}`);
        }
        if (savedManifest.id !== id || savedManifest.hardcore !== hardcore || typeof savedManifest.seed !== 'string') {
          throw new Error('Cannot resume the saved world: run metadata does not match.');
        }
        run.seed = seed = savedManifest.seed;
        stagedHardcore = hardcore && savedManifest.stagedHardcore === true;
      } else await mkdir(directory, { mode: 0o700 });
      await Promise.all([data, recording, sockets].map(path => mkdir(path, { mode: 0o700, recursive: Boolean(resume) })));
      if (resume) await clearStaleRunSockets(directory, sockets);
      if (config.lab?.checkpoint) await restoreCheckpoint(config.lab.checkpoint.path, world, { isolatedContainer: true });
      else if (!resume) await mkdir(world, { mode: 0o700 });
      if (Buffer.byteLength(join(sockets, 'viewer.sock')) >= 108) throw new Error('Run directory is too long for Unix sockets.');
      const [gameplay, decision] = await Promise.all([
        readFile(prompt, 'utf8'), readFile(new URL('../deploy/decision.txt', import.meta.url), 'utf8'),
      ]);
      const extraInstructions = decision.trim();
      const promptText = config.lab?.instruction ?? config.lab?.fixture?.instruction ??
        (extraInstructions ? `${gameplay.trimEnd()}\n\n${extraInstructions}` : gameplay);
      const selectedImage = (resume && savedManifest?.imageDigest) || config.lab?.image || config.collection?.runtime?.image ||
        config.pinnedRelease?.localImage || config.image || mineImage;
      const inspected = await inspectGameImage(selectedImage, { signal, onBuild: () => {
        run.detail = 'Minecraft image is missing. Building the current version automatically.';
      } });
      run.detail = null;
      const [image] = JSON.parse(inspected.stdout);
      const labels = image.Config.Labels ?? {};
      const cameraName = `Cam_${id}`;
      const camera = labels['org.opencontainers.image.acacia-recording'] === 'native-first-person'
        ? createRecordingCamera({ name: cameraName, directory: recording, signal,
          write: command => server.stdin.write(command),
          report: failure => console.error(`[recording] ${failure.message}`) })
        : undefined;
      const sourceCommit = labels['org.opencontainers.image.acacia-revision'];
      const sourceWorkingTree = labels['org.opencontainers.image.acacia-working-tree'];
      const sourceDigest = labels['org.opencontainers.image.acacia-source-digest'];
      if (!savedManifest && config.pinnedRelease && (sourceCommit !== config.pinnedRelease.commit ||
          sourceDigest !== config.pinnedRelease.digest || sourceWorkingTree !== 'clean')) {
        throw new Error('The local bot image differs from the promoted release.');
      }
      const monorepoImage = /^[a-f0-9]{40}$/.test(sourceCommit ?? '') &&
        ['clean', 'dirty'].includes(sourceWorkingTree) && /^[a-f0-9]{64}$/.test(sourceDigest ?? '') &&
        labels['org.opencontainers.image.source'] === 'https://github.com/jakemaly/acacia';
      const validLegacyImage = labels['org.opencontainers.image.revision'] === revision &&
        labels['org.opencontainers.image.base-revision'] === revision &&
        labels['org.opencontainers.image.source'] === forkRepository &&
        /^[a-f0-9]{40}$/.test(labels['org.opencontainers.image.fork-revision'] ?? '') &&
        (config.lab?.candidateImage || labels['org.opencontainers.image.fork-revision'] === forkCommit);
      if (!monorepoImage && !validLegacyImage) {
        throw new Error('The Mine AI image does not identify a supported Acacia build.');
      }
      if (config.liveTrial && (!hardcore || config.lab || !stagedHardcore ||
          !livePolicies.includes(config.liveTrial.policy) || config.liveTrial.release !== sourceCommit ||
          sourceWorkingTree !== 'clean' || sourceDigest !== config.pinnedRelease?.digest)) {
        throw new Error('Live trial requires the selected staged Hardcore release.');
      }
      if (resume && !isDeepStrictEqual(config.liveTrial, savedManifest.liveTrial)) {
        throw new Error('Cannot resume a trial with a different policy.');
      }
      const runtime = { image: image.Id, imageDigest: image.Id, forkRepository: labels['org.opencontainers.image.source'],
        forkCommit: labels['org.opencontainers.image.fork-revision'],
        forkWorkingTree: labels['org.opencontainers.image.fork-working-tree'] ?? 'clean',
        ...(monorepoImage ? { sourceCommit, sourceWorkingTree, sourceDigest } : {}),
        jarHash, promptSha256: stagedHardcore ? stagePromptDigest : createHash('sha256').update(promptText).digest('hex'),
        ...(stagedHardcore && { stagedHardcore: true }),
        ...(config.liveTrial && { liveTrial: config.liveTrial }),
        hardcore, profile, model: run.model, thinkingLevel: config.thinkingLevel ?? thinkingLevel,
        lab: config.lab?.summary, candidateImage: Boolean(config.lab?.candidateImage) };
      if (savedManifest && (savedManifest.imageDigest !== image.Id || savedManifest.sourceDigest !== sourceDigest || savedManifest.jarHash !== jarHash)) {
        throw new Error('Cannot resume the saved world with a different runtime.');
      }
      if (config.collection?.runtime && !isDeepStrictEqual(config.collection.runtime, runtime)) {
        throw new Error('The current Minecraft runtime differs from this collection session.');
      }
      if (config.collection) config.collection.runtime = runtime;
      if (!savedManifest) await writeFile(join(directory, 'run.json.tmp'), JSON.stringify({
        id, seed, bot, version: '1.21.4', revision, forkRepository, forkCommit, imageDigest: image.Id, ...runtime,
        parent: config.parent, collectionSession: config.collection?.id, lab: config.lab?.summary, slot: config.slot,
      }, null, 2));
      if (!savedManifest) await rename(join(directory, 'run.json.tmp'), join(directory, 'run.json'));
      hasManifest = true;
      if (resume) await rm(join(directory, 'result.json'), { force: true });
      signal.throwIfAborted();
      const jar = config.jar ?? join(config.root, 'server.jar');
      await verifiedJar(config.root, jar, signal);
      signal.throwIfAborted();
      await writeFile(join(world, 'eula.txt'), 'eula=true\n');
      if (!config.lab?.checkpoint && !resume) await writeFile(join(world, 'server.properties'), [
        'online-mode=false', 'gamemode=spectator', 'force-gamemode=true',
        `difficulty=${setupFixture?.difficulty ?? (hardcore ? 'hard' : 'normal')}`, `hardcore=${hardcore}`,
        `level-seed=${seed}`, ...(setupFixture?.worldType === 'flat' ? ['level-type=minecraft:flat'] : []),
        'view-distance=10', 'simulation-distance=10', 'spawn-protection=0',
        'enable-rcon=false', 'enable-command-block=false', '',
      ].join('\n'));
      if (config.recoverRuntime && hardcore && !config.lab) await configureJavaWatchdog(world);
      await createRunNetwork({ name: network, label, docker, signal });
      networkCreated = true;
      signal.throwIfAborted();
      let botPromoted = false;
      const serverOutput = [];
      ({ child: server, done: serverExit } = launch('server', [
        ...common, '--name', serverName, '--network-alias', 'minecraft', '-i',
        '--memory', '3584m', '--cpus', '3', '--pids-limit', '256',
        '-v', `${world}:/data:rw`, '-v', `${jar}:/server.jar:ro`, '-w', '/data',
        serverImage, 'java', '-DbundlerRepoDir=/tmp/minecraft-bundler', '-Xmx2G', '-jar', '/server.jar', 'nogui',
      ], line => {
        serverOutput.push(line);
        if (serverOutput.length > 500) serverOutput.shift();
        if (line.includes(']: Done (')) ready = true;
        if (line.endsWith(']: Stopping server')) stoppingJava = true;
        if (stoppingJava && line.endsWith('All dimensions are saved')) savedWorld = true;
        if (!botPromoted && line.endsWith(`]: ${bot} joined the game`)) {
          botPromoted = true;
          server.stdin.write(`gamemode survival ${bot}\n`);
        }
        camera?.onLine(line);
        const joined = line.match(/\[Server thread\/INFO\]: (\w+) joined the game$/)?.[1];
        if (joined && joined !== bot && !(camera && joined === cameraName)) record('spectator', { name: joined });
        const evidence = dragonAdvancement(line);
        if (evidence) observeDragonAdvancement(evidence);
      }));
      await waitForJavaStartup(() => ready, serverExit, { signal });
      if (resume) {
        const saved = await readFile(fightFile, 'utf8').then(JSON.parse).catch(error => {
          if (error.code !== 'ENOENT') record('dragon_evidence_error', { detail: error.message });
          return null;
        });
        if (saved?.runId === id) fightBaseline = saved.before;
        if (stagedHardcore) {
          const priorLog = await readFile(join(directory, 'server.log'), 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return '';
          });
          const priorWin = dragonAdvancement(priorLog);
          if (priorWin) observeDragonAdvancement(priorWin);
        }
      }
      if (!fightBaseline) {
        const before = await readFight();
        if (before?.seed === seed && before.killed === false && before.previous === false) {
          fightBaseline = before;
          await writeFight({ runId: id, before });
        }
      }
      ({ done: mineExit } = launch('mine-ai', [
        ...common, '--name', mineName, '--memory', '4g', '--cpus', '4', '--pids-limit', '512',
        '-v', `${data}:/data:rw`, '-v', `${recording}:/recording:rw`, '-v', `${sockets}:/sockets:rw`,
        '-e', 'HOME=/data', '-e', `MINECRAFT_BOT=${bot}`, '-e', 'MINE_AI_RECORDING_DIR=/recording',
        ...(camera ? ['-e', `MINE_AI_CAMERA_NAME=${cameraName}`] : []),
        ...(config.viewerPrefix ? ['-e', `MINE_AI_VIEWER_PREFIX=${config.viewerPrefix}`] : []),
        '-e', `MINE_AI_BASE_POLICY=${JSON.stringify(minePolicy(profile))}`, image.Id,
      ]));
      const mcp = join(directory, 'mcp.sock');
      await waitFor(() => pinSocket('mcp'), mineExit);
      const dispatcher = new Agent({ connect: { socketPath: mcp } });
      const health = async () => {
        const response = await fetch('http://127.0.0.1:25575/health', {
          dispatcher, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        });
        const status = await response.json();
        const failure = status.runtime?.failure;
        runtimeFailurePending = status.runtime?.state === 'failing';
        if (failure?.code) {
          if (runtimeFailureCodes.has(failure.code)) runtimeFailure = failure;
          throw Object.assign(new Error(failure.message), { runtimeFailure: failure });
        }
        const minecraft = status.minecraft;
        if (minecraft?.username === bot && (hardcore || collector || config.lab)) {
          if (minecraft.gamemode === 'survival') survivalStarted = true;
          const reportedDeath = minecraft.lastDeath;
          let newDeath = false;
          if (reportedDeath && (!death || reportedDeath.observedAt !== death.observedAt)) {
            death = reportedDeath;
            newDeath = true;
          } else if (hardcore && survivalStarted && minecraft.gamemode === 'spectator' && !death) {
            death = await recordedDeath(directory).catch(() => null) ?? {
              observedAt: new Date().toISOString(),
              cause: 'Acacia entered spectator mode after entering Survival.',
            };
            newDeath = true;
          }
          if (newDeath) {
            record('death', { death });
            if (hardcore || config.lab) {
              run.labStopReason = config.lab ? 'death' : undefined;
              finish(death.cause);
              abort.abort();
            } else {
              void collector.death(death);
            }
          }
        }
        const connected = status.ok && minecraft?.connected && minecraft.username === bot;
        camera?.observe(connected ? minecraft : null);
        if (!connected) return null;
        const { health, food, inventory, gamemode, dimension } = status.minecraft;
        run.player = { health, food, inventory, position: status.minecraft.position };
        if (fightBaseline && run.state === 'running' && gamemode === 'survival' && health > 0 &&
            (dimension === 'the_end' || dimension === 'minecraft:the_end')) {
          if (!savedFight && (!proof || requireSavedFight) && !death && Date.now() >= nextFightProbe) {
            nextFightProbe = Date.now() + 10_000;
            await checkFight({ dimension: 'minecraft:the_end', mode: gamemode, health });
            if (!savedFight && !signal.aborted) server.stdin.write('execute in minecraft:the_end positioned 0 64 0 unless entity @e[type=minecraft:ender_dragon,distance=..192] run save-all\n');
          }
        }
        if (run.state === 'running' && gamemode === 'survival') void collector?.sample(status.minecraft);
        return { gamemode, health, food };
      };
      try {
        await waitFor(async () => botPromoted && (await health().catch(() => null))?.gamemode === 'survival', mineExit);
        if (setupFixture && !resume) {
          const marker = `LAB_SETUP_${id}`;
          for (const command of setupFixture.prepareBefore ?? []) server.stdin.write(`${command}\n`);
          server.stdin.write(`/say ${marker}_WORLD_READY\n`);
          await waitFor(() => serverOutput.some(line => line.includes(`${marker}_WORLD_READY`)), serverExit);
          for (const [index, check] of (setupFixture.preflight ?? []).entries()) {
            const { x, y, z } = check.pos;
            const block = check.name.includes(':') ? check.name : `minecraft:${check.name}`;
            const passed = `${marker}_PREFLIGHT_${index}_PASS`;
            const failed = `${marker}_PREFLIGHT_${index}_FAIL`;
            server.stdin.write(`/execute in ${check.dimension} if block ${x} ${y} ${z} ${block} run say ${passed}\n`);
            server.stdin.write(`/execute in ${check.dimension} unless block ${x} ${y} ${z} ${block} run say ${failed}\n`);
            await waitFor(() => serverOutput.some(line => line.includes(passed) || line.includes(failed)), serverExit);
            if (serverOutput.some(line => line.includes(failed))) throw new Error(`Fixture preflight failed at ${x}, ${y}, ${z}.`);
          }
          for (const command of setupFixture.prepare ?? []) server.stdin.write(`${command}\n`);
          const setupComplete = `${marker}_SETUP_COMPLETE`;
          server.stdin.write(`/say ${setupComplete}\n`);
          await waitFor(() => serverOutput.some(line => line.includes(setupComplete)), serverExit);
          const readyAt = setupFixture.startWhen?.foodAtMost;
          if (readyAt !== undefined) {
            await waitFor(async () => (await health())?.food <= readyAt, serverExit);
            for (const command of setupFixture.startCommands ?? []) server.stdin.write(`${command}\n`);
            const startMarker = `${marker}_START`;
            server.stdin.write(`/say ${startMarker}\n`);
            await waitFor(() => serverOutput.some(line => line.includes(startMarker)), serverExit);
          }
        }
        if (!await pinSocket('viewer') || !await pinSocket('game')) throw new Error('Mine AI viewer or spectator socket is missing.');
        forwards.push(await forward(config.viewerHost ?? config.host, config.viewerPort, join(directory, 'viewer.sock'), config.viewerHost ? new Set([config.viewerHost]) : config.allowed));
        forwards.push(await forward(config.host, config.gamePort, join(directory, 'game.sock'), config.allowed));
        signal.throwIfAborted();
        run.state = 'running';
        const collectLabEvidence = createLabEvidenceCollector({ id, serverOutput,
          write: command => server.stdin.write(command), waitFor, serverExit });
        agent = (config.play ?? play)({ directory, socket: mcp, agentDir: config.agentDir,
          signal: stagedHardcore ? AbortSignal.any([signal, agentAbort.signal]) : signal, record, promptText,
          collectContext: Boolean(collector), inference: config.inference, modelId: config.modelId, stagedHardcore, liveTrial: config.liveTrial,
          lab: config.lab?.fixture ?? (config.lab?.checkpoint ? { controller: { type: 'agent' }, checks: config.lab.checks } : undefined),
          resumeSession: resume || (config.lab?.checkpoint?.metadata?.context ? join(world, 'pi.jsonl') : undefined),
          resumeSettings: config.lab?.checkpoint?.metadata?.contextSettings,
          instruction: config.lab?.instruction,
          collectLabEvidence: async checks => ({ ...await collectLabEvidence(checks), serverDragonKill: Boolean(proof), savedDragonFight: savedFight }),
          async onLabControllerStart() {
            const commands = config.lab?.fixture?.activateCommands ?? [];
            if (!commands.length) return;
            for (const command of commands) server.stdin.write(`${command}\n`);
            const marker = `LAB_ACTIVATED_${id}`;
            server.stdin.write(`/say ${marker}\n`);
            await waitFor(() => serverOutput.some(line => line.includes(marker)), serverExit);
          },
          onLabOutcome(outcome) {
            run.labOutcome = outcome;
            run.labStopReason = outcome.passed ? 'verified_outcome' : 'criteria_failed';
            run.detail = outcome.passed ? 'Lab outcome passed.'
              : outcome.controllerResult?.error ?? 'Lab controller finished without satisfying its checks.';
            finish(run.detail);
            abort.abort();
          },
        });
        const limitMs = config.lab?.timeLimitMs ?? config.lab?.fixture?.timeLimitMs;
        const timeout = limitMs ? delay(limitMs, undefined, { signal }).then(() => {
          if (signal.aborted) return null;
          run.labStopReason = 'time_limit';
          finish('Lab time limit reached.');
          abort.abort(new Error('Lab time limit reached.'));
          return null;
        }) : new Promise(() => {});
        const watchConnection = minecraftConnectionWatchdog();
        const watchdog = async () => {
          while (!signal.aborted) {
            await delay(hardcore ? 1000 : 3000, undefined, { signal });
            const started = performance.now();
            if (pendingDragonSave && started - pendingDragonSave > 120_000) {
              throw new Error('Minecraft awarded Free the End but did not save the completed fight within two minutes.');
            }
            const connected = await health().catch(error => {
              if (error.runtimeFailure) throw error;
              return false;
            });
            const disconnect = watchConnection(connected, started);
            if (disconnect) {
              runtimeFailure = disconnect;
              throw Object.assign(new Error(disconnect.message), { runtimeFailure: disconnect });
            }
          }
          return null;
        };
        const agentResult = agent.then(detail => pendingDragonSave ? terminal : detail, failure => {
          if (pendingDragonSave) return terminal;
          throw failure;
        });
        run.detail = await Promise.race([agentResult, terminal, timeout, watchdog(), exited(serverExit), exited(mineExit)]);
      } finally {
        try {
          if (!runtimeFailure && !signal.aborted && !proof && !death && config.recoverRuntime) {
            await health().catch(() => null);
            for (let attempt = 0; attempt < 3 && runtimeFailurePending && !signal.aborted; attempt++) {
              await delay(250, undefined, { signal });
              await health().catch(() => null);
            }
          }
        } finally {
          await dispatcher.destroy();
        }
      }
    } catch (failure) {
      stopped = signal.reason === operatorStop;
      if (!stopped && !proof && !run.labStopReason) error ??= signal.reason?.message ?? failure.message;
      if (config.lab && !run.labStopReason && !stopped) run.labStopReason = 'run_error';
    } finally {
      stopped ||= signal.reason === operatorStop;
      run.state = 'saving';
      if (!(runtimeFailure && canRecover())) collector?.stop();
      abort.abort();
      forwards.forEach(close => close());
      if (agent) {
        agentSettled = await Promise.race([agent.then(() => true, () => true), delay(5000, false, { ref: false })]);
        if (!agentSettled) error ??= 'Pi did not stop promptly.';
      }
      if (mineExit) {
        try {
          const recordingStatus = await requestRecordingStop(recording);
          if (recordingStatus?.state === 'failed') console.error(`[recording] ${recordingStatus.error}`);
        } catch (failure) {
          console.error(`[recording] Could not request finalization: ${failure.message}`);
        }
        await stopContainer(mineName, mineExit, 45);
      }
      if (serverExit) {
        server.stdin.end('stop\n');
        const saved = await Promise.race([serverExit, delay(25_000, false, { ref: false })]);
        if (!saved) await stopContainer(serverName, serverExit);
        if (ready && !savedWorld) error ??= 'Minecraft exited without confirming the world save.';
      }
      if (networkCreated) {
        await docker(['network', 'rm', network], { timeout: 15_000 }).catch(failure => {
          resourcesReleased = false;
          error ??= failure.message;
        });
      }
      if (hasManifest) {
        for (const name of ['mcp', 'viewer', 'game']) await rm(join(directory, `${name}.sock`), { force: true });
      }
      if ((hardcore || config.lab) && hasManifest && !death) {
        try {
          death = await recordedDeath(directory);
          if (!death && runtimeFailure && savedWorld) {
            death = await savedJavaDeath(directory, bot, runtimeFailure.observedAt);
            if (death) record('death', { death });
          }
        } catch (failure) {
          error ??= `Could not read death evidence: ${failure.message}`;
        }
      }
      if (death && (hardcore || config.lab)) {
        proof = undefined;
        if (config.lab) run.labStopReason = 'death';
      }
      if (savedWorld && !death && !savedFight && (!proof || requireSavedFight)) {
        const player = await readSavedEndPlayer(directory, bot).catch(() => null);
        await checkFight(player).catch(failure => { error ??= failure.message; });
      }
      stopped ||= lifecycle.signal.reason === operatorStop;
      if (config.lab && !run.labStopReason) run.labStopReason = 'incomplete';
      const labResult = config.lab ? labTerminalResult(run, { death, error, operatorStop }) : undefined;
      let state = labResult?.state ?? (proof ? 'won' : stopped ? 'stopped' : hardcore && death ? 'dead' : 'incomplete');
      const labDetail = labResult && (death ? labResult.detail : run.detail ?? labResult.detail);
      const savedPlayer = runtimeFailure && savedWorld && state === 'incomplete' && survivalStarted
        ? await readSavedPlayer(directory, bot).catch(() => null) : null;
      resumeEligible = canRecover() && resourcesReleased && agentSettled && savedPlayer?.health > 0 && savedPlayer.health <= 20;
      let detail = proof ?? labDetail ?? (state === 'dead' ? death.cause ?? 'Minecraft recorded Acacia’s death.'
        : stopped ? operatorStop.message : runtimeFailure?.message ?? error ?? run.detail ?? 'Attempt ended before a verified outcome.');
      if (!proof && state === 'incomplete' && runtimeFailure && config.recoverRuntime && !lifecycle.signal.aborted) {
        if (!resourcesReleased) detail += ' Docker did not release the previous world resources.';
        else if (!agentSettled) detail += ' The previous Pi session did not stop.';
        else if (!savedPlayer || !(savedPlayer.health > 0 && savedPlayer.health <= 20)) detail += ' The Java save did not confirm a surviving player.';
        else if (!canRecover()) detail += ' Automatic recovery reached its retry limit.';
      }
      if (hasManifest) {
        if (runtimeFailure) record('runtime_interrupted', { failure: runtimeFailure, resumeEligible, savedWorld });
        const liveTrial = config.liveTrial && await finishDuskTrial(directory, bot, config.liveTrial).catch(() =>
          ({ ...config.liveTrial, applied: null, diamond: null, duringSequence: false }));
        const saveResult = async () => {
          const temporary = join(directory, 'result.json.tmp');
          await writeFile(temporary, JSON.stringify({
            state, detail, death, liveTrial, player: run.player, stage: run.stage, labOutcome: run.labOutcome, stopReason: run.labStopReason,
            runtimeFailure, runtimeRestarts: run.runtimeRestarts,
            cleanupError: state !== 'incomplete' ? error : undefined,
          }, null, 2));
          await rename(temporary, join(directory, 'result.json'));
        };
        await saveResult();
        if (!config.lab && ['dead', 'incomplete'].includes(state) && lifecycle.signal.reason === operatorStop) {
          state = 'stopped';
          detail = operatorStop.message;
          resumeEligible = false;
          await saveResult();
        }
      }
      Object.assign(run, { state, detail, death, runtimeFailure });
    }
    return resumeEligible;

    function launch(name, args, onLine) {
      const child = spawn('docker', ['run', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      const log = createWriteStream(join(directory, `${name}.log`), { mode: 0o600, flags: resume ? 'a' : 'w' });
      log.on('error', fail);
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        try {
          onLine?.(line);
          log.write(`${line}\n`);
        } catch (failure) {
          fail(failure);
        }
      });
      child.stderr.pipe(log, { end: false });
      const done = new Promise(resolve => {
        child.once('error', failure => resolve(`${name}: ${failure.message}`));
        child.once('close', code => { log.end(); resolve(`${name} exited (${code}).`); });
      });
      return { child, done };
    }

    async function pinSocket(name) {
      const filename = `${name}.sock`;
      const pinned = join(directory, filename);
      try {
        await link(join(sockets, filename), pinned);
      } catch (failure) {
        if (failure.code === 'ENOENT') return false;
        throw failure;
      }
      if (!(await lstat(pinned)).isSocket()) throw new Error(`Invalid ${name} socket from Mine AI.`);
      return true;
    }

    async function stopContainer(name, done, graceSeconds = 12) {
      try {
        await docker(['stop', '-t', String(graceSeconds), name], { timeout: (graceSeconds + 8) * 1000 });
      } catch (failure) {
        const gone = await Promise.race([done, delay(1000, false, { ref: false })]);
        if (!gone) error ??= failure.message;
      }
      if (!await Promise.race([done, delay(3000, false, { ref: false })])) {
        resourcesReleased = false;
        error ??= `Docker did not release ${name} after stop.`;
      }
    }

    async function requestRecordingStop(directory) {
      const request = join(directory, 'stop.request');
      try {
        await writeFile(request, '', { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; attempt < 100; attempt++) {
          try {
            const status = JSON.parse(await readFile(join(directory, 'recording.json'), 'utf8'));
            if (status.state === 'complete' || status.state === 'failed') return status;
          } catch (failure) {
            if (failure.code !== 'ENOENT') throw failure;
            if (attempt >= 10) return null;
          }
          await delay(200);
        }
        return null;
      } finally {
        await rm(request, { force: true });
      }
    }

    function waitFor(check, done) {
      return waitForStartup(check, done, { signal });
    }
  }
}

function labTerminalResult(run, { death, error, operatorStop }) {
  if (!death && run.labOutcome?.passed) return { state: 'passed', detail: 'Lab outcome passed.' };
  const terminal = {
    criteria_failed: { state: 'failed', detail: 'Lab controller finished without satisfying its checks.' },
    death: { state: 'dead', detail: death?.cause ?? 'Acacia died during the lab attempt.' },
    time_limit: { state: 'timed_out', detail: 'Lab time limit reached.' },
    operator_stop: { state: 'stopped', detail: operatorStop.message },
    run_error: { state: 'failed', detail: error ?? 'The lab run failed before it could verify an outcome.' },
    incomplete: { state: 'incomplete', detail: error ?? run.detail ?? 'The attempt ended without a verified outcome.' },
  };
  return terminal[run.labStopReason] ?? { state: 'incomplete', detail: error ?? 'The lab attempt ended without a verified outcome.' };
}

export function waitForJavaStartup(check, done, options) {
  return waitForStartup(check, done, { ...options, timeoutMs: 240_000 });
}

async function waitForStartup(check, done, { signal, wait = delay, timeoutMs = 90_000 }) {
  const controller = new AbortController();
  const polling = AbortSignal.any([signal, controller.signal]);
  try {
    await Promise.race([exited(done), (async () => {
      for (let elapsed = 0; elapsed < timeoutMs; elapsed += 500) {
        polling.throwIfAborted();
        if (await check()) return;
        await wait(500, undefined, { signal: polling, ref: false });
      }
      throw new Error('Minecraft startup timed out. See the run logs.');
    })()]);
  } finally {
    controller.abort();
  }
}

async function exited(done) {
  throw new Error(await done);
}
