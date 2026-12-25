import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, appendFileSync, createWriteStream } from 'node:fs';
import { access, link, lstat, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Agent, fetch } from 'undici';
import { play, providers } from './pi.mjs';
import { createRunNetwork } from './docker-network.mjs';
import { createRecordingCamera } from './recording-camera.mjs';
import { dragonEvidenceFile, readDragonFight, readSavedEndPlayer, readSavedPlayer, savedFightProof } from './dragon-proof.mjs';
import { recordedDeath, savedJavaDeath } from './server-death.mjs';

const docker = promisify(execFile).bind(null, 'docker');
const serverImage = 'eclipse-temurin:21-jre@sha256:a80c51f2d09a3e7e00d521f1c817bbceb6b3be94109b4a784d46078099882dda';
export const mineImage = 'minecraft-mine-ai:latest';
const jarHash = '4707d00eb834b446575d89a61a11b5d548d8c001';
const bot = 'Acacia';
const advancement = 'minecraft:end/kill_dragon';
const owner = root => `acacia=${root}`;
const basePolicy = {
  combat: {
    critical_health: 8,
    engage_min_health: 12,
    recover_to_health: 18,
    protected_wait_ticks: 300,
    volley_wait_ticks: 100,
    hide: 'when_recovery_possible',
  },
  navigation: { hostile_avoidance_multiplier: 1 },
};
const runtimeRecoveryWindow = 10 * 60_000;
const runtimeRecoveryLimit = 2;
const runtimeFailureCodes = new Set(['RUNTIME_UNRESPONSIVE', 'RUNTIME_EXITED']);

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

export async function clearStaleRunSockets(directory, sockets) {
  await Promise.all(['mcp', 'viewer', 'game'].flatMap(name => [directory, sockets]
    .map(path => rm(join(path, `${name}.sock`), { force: true }))));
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
  let seed = randomBytes(8).readBigInt64BE().toString();
  const directory = join(config.root, id);
  const sockets = join(directory, 'io');
  const serverName = `mineai-${id}-server`;
  const mineName = `mineai-${id}-bot`;
  const network = `mineai-${id}`;
  const lifecycle = new AbortController();
  const operatorStop = new Error('Stopped by operator.');
  const run = {
    id, seed, state: 'starting', detail: null,
    stop() {
      lifecycle.abort(operatorStop);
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
      return !lifecycle.signal.aborted && retries.length < runtimeRecoveryLimit;
    }
    for (;;) {
      if (!await execute(resume, canRecover) || lifecycle.signal.aborted) return;
      retries.push(performance.now());
      resume = true;
      run.state = 'starting';
      run.detail = 'Reconnecting Acacia to the saved world.';
      run.runtimeRestarts = (run.runtimeRestarts ?? 0) + 1;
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
      } catch (failure) {
        fail(new Error(`Could not record run activity: ${failure.message}`));
      }
    };
    const world = join(directory, 'server');
    const data = join(directory, 'bot');
    const recording = resume
      ? join(directory, 'recording', 'segments', randomUUID().replaceAll('-', '').slice(0, 12))
      : join(directory, 'recording');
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
    let fightBaseline, savedFight = false, nextFightProbe = 0;
    let finish;
    const terminal = new Promise(resolve => { finish = resolve; });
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
      finish(value);
      abort.abort();
    }
    async function checkFight(player) {
      if (savedFight || proof || death || !fightBaseline || !player) return;
      const after = await readFight();
      const evidence = { runId: id, before: fightBaseline, after, player };
      const verifier = savedFightProof(id, seed, evidence, after);
      if (!verifier || death) return;
      await writeFight(evidence);
      savedFight = true;
      acceptProof(verifier, 'dragon_fight_verified');
    }
    try {
      if (resume) {
        try {
          savedManifest = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
          await access(join(world, 'world', 'level.dat'));
        } catch (failure) {
          throw new Error(`Cannot resume the saved world: ${failure.message}`);
        }
        if (savedManifest.id !== id || savedManifest.hardcore !== true || typeof savedManifest.seed !== 'string') {
          throw new Error('Cannot resume the saved world: run metadata does not match.');
        }
        run.seed = seed = savedManifest.seed;
      } else await mkdir(directory, { mode: 0o700 });
      await Promise.all([data, recording, sockets].map(path => mkdir(path, { mode: 0o700, recursive: Boolean(resume) })));
      if (resume) await clearStaleRunSockets(directory, sockets);
      if (!resume) await mkdir(world, { mode: 0o700 });
      if (Buffer.byteLength(join(sockets, 'viewer.sock')) >= 108) throw new Error('Run directory is too long for Unix sockets.');
      const [gameplay, decision] = await Promise.all(['hardcore.txt', 'decision.txt']
        .map(name => readFile(new URL(`../deploy/${name}`, import.meta.url), 'utf8')));
      const promptText = `${gameplay.trimEnd()}\n\n${decision.trim()}`;
      const providerName = savedManifest ? savedManifest.provider ?? 'claude' : config.provider ?? 'claude';
      const provider = providers[providerName];
      if (!provider) throw new Error(`Unknown provider ${providerName}. Use ${Object.keys(providers).join(' or ')}.`);
      const modelId = savedManifest?.model ?? config.model ?? provider.modelId;
      const selectedImage = savedManifest?.imageDigest || config.image || mineImage;
      const inspected = await inspectGameImage(selectedImage, { signal, onBuild: () => {
        run.detail = 'Minecraft image is missing. Building the current version automatically.';
        console.log(run.detail);
      } });
      run.detail = null;
      const [image] = JSON.parse(inspected.stdout);
      const labels = image.Config.Labels ?? {};
      const sourceDigest = labels['org.opencontainers.image.acacia-source-digest'];
      if (!/^[a-f0-9]{64}$/.test(sourceDigest ?? '')) throw new Error('The image was not built by deploy/build-bot-image.sh.');
      const cameraName = `Cam_${id}`;
      const camera = createRecordingCamera({ name: cameraName, directory: recording, signal,
        write: command => server.stdin.write(command),
        report: failure => console.error(`[recording] ${failure.message}`) });
      if (savedManifest && (savedManifest.imageDigest !== image.Id || savedManifest.sourceDigest !== sourceDigest || savedManifest.jarHash !== jarHash)) {
        throw new Error('Cannot resume the saved world with a different runtime.');
      }
      if (!savedManifest) await writeFile(join(directory, 'run.json.tmp'), JSON.stringify({
        id, seed, bot, version: '1.21.4', imageDigest: image.Id,
        sourceCommit: labels['org.opencontainers.image.acacia-revision'],
        sourceWorkingTree: labels['org.opencontainers.image.acacia-working-tree'], sourceDigest, jarHash,
        promptSha256: createHash('sha256').update(promptText).digest('hex'),
        hardcore: true, policy: basePolicy, provider: providerName, model: modelId, thinkingLevel: provider.thinkingLevel,
      }, null, 2));
      if (!savedManifest) await rename(join(directory, 'run.json.tmp'), join(directory, 'run.json'));
      hasManifest = true;
      if (resume) await rm(join(directory, 'result.json'), { force: true });
      signal.throwIfAborted();
      const jar = config.jar ?? join(config.root, 'server.jar');
      await verifiedJar(config.root, jar, signal);
      signal.throwIfAborted();
      await writeFile(join(world, 'eula.txt'), 'eula=true\n');
      if (!resume) await writeFile(join(world, 'server.properties'), [
        'online-mode=false', 'gamemode=spectator', 'force-gamemode=true', 'difficulty=hard', 'hardcore=true',
        `level-seed=${seed}`, 'view-distance=10', 'simulation-distance=10', 'spawn-protection=0',
        'enable-rcon=false', 'enable-command-block=false', 'max-tick-time=180000', '',
      ].join('\n'));
      await docker(['image', 'inspect', serverImage], { signal })
        .catch(() => docker(['pull', serverImage], { timeout: 10 * 60_000, signal }));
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
        camera.onLine(line);
        const joined = line.match(/\[Server thread\/INFO\]: (\w+) joined the game$/)?.[1];
        if (joined && joined !== bot && joined !== cameraName) record('spectator', { name: joined });
        const evidence = dragonAdvancement(line);
        if (evidence) acceptProof(evidence, 'advancement');
      }));
      await waitForJavaStartup(() => ready, serverExit, { signal });
      if (resume) {
        const saved = await readFile(fightFile, 'utf8').then(JSON.parse).catch(error => {
          if (error.code !== 'ENOENT') record('dragon_evidence_error', { detail: error.message });
          return null;
        });
        if (saved?.runId === id) fightBaseline = saved.before;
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
        '-e', `MINE_AI_CAMERA_NAME=${cameraName}`,
        '-e', `MINE_AI_BASE_POLICY=${JSON.stringify(basePolicy)}`, image.Id,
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
        if (minecraft?.username === bot) {
          if (minecraft.gamemode === 'survival') survivalStarted = true;
          const reportedDeath = minecraft.lastDeath;
          let newDeath = false;
          if (reportedDeath && (!death || reportedDeath.observedAt !== death.observedAt)) {
            death = reportedDeath;
            newDeath = true;
          } else if (survivalStarted && minecraft.gamemode === 'spectator' && !death) {
            death = await recordedDeath(directory).catch(() => null) ?? {
              observedAt: new Date().toISOString(),
              cause: 'Acacia entered spectator mode after entering Survival.',
            };
            newDeath = true;
          }
          if (newDeath) {
            record('death', { death });
            finish(death.cause);
            abort.abort();
          }
        }
        const connected = status.ok && minecraft?.connected && minecraft.username === bot;
        camera.observe(connected ? minecraft : null);
        if (!connected) return null;
        const { health, food, inventory, gamemode, dimension } = status.minecraft;
        run.player = { health, food, inventory, position: status.minecraft.position };
        if (fightBaseline && run.state === 'running' && gamemode === 'survival' && health > 0 &&
            (dimension === 'the_end' || dimension === 'minecraft:the_end')) {
          if (!savedFight && !proof && !death && Date.now() >= nextFightProbe) {
            nextFightProbe = Date.now() + 10_000;
            await checkFight({ dimension: 'minecraft:the_end', mode: gamemode, health });
            if (!savedFight && !signal.aborted) server.stdin.write('execute in minecraft:the_end positioned 0 64 0 unless entity @e[type=minecraft:ender_dragon,distance=..192] run save-all\n');
          }
        }
        return { gamemode, health, food };
      };
      try {
        await waitFor(async () => botPromoted && (await health().catch(() => null))?.gamemode === 'survival', mineExit);
        if (!await pinSocket('viewer') || !await pinSocket('game')) throw new Error('Mine AI viewer or spectator socket is missing.');
        forwards.push(await forward(config.host, config.viewerPort, join(directory, 'viewer.sock'), config.allowed));
        forwards.push(await forward(config.host, config.gamePort, join(directory, 'game.sock'), config.allowed));
        signal.throwIfAborted();
        run.state = 'running';
        agent = play({ directory, socket: mcp, agentDir: config.agentDir, signal, record, promptText, resume,
          inference: provider.connect, modelId });
        const watchConnection = minecraftConnectionWatchdog();
        const watchdog = async () => {
          while (!signal.aborted) {
            await delay(1000, undefined, { signal });
            const started = performance.now();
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
        run.detail = await Promise.race([agent, terminal, watchdog(), exited(serverExit), exited(mineExit)]);
      } finally {
        try {
          if (!runtimeFailure && !signal.aborted && !proof && !death) {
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
      if (!stopped && !proof) error ??= signal.reason?.message ?? failure.message;
    } finally {
      stopped ||= signal.reason === operatorStop;
      run.state = 'saving';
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
      if (hasManifest && !death) {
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
      if (death) proof = undefined;
      if (savedWorld && !death && !savedFight && !proof) {
        const player = await readSavedEndPlayer(directory, bot).catch(() => null);
        await checkFight(player).catch(failure => { error ??= failure.message; });
      }
      stopped ||= lifecycle.signal.reason === operatorStop;
      const state = proof ? 'won' : stopped ? 'stopped' : death ? 'dead' : 'incomplete';
      const savedPlayer = runtimeFailure && savedWorld && state === 'incomplete' && survivalStarted
        ? await readSavedPlayer(directory, bot).catch(() => null) : null;
      resumeEligible = canRecover() && resourcesReleased && agentSettled && savedPlayer?.health > 0 && savedPlayer.health <= 20;
      let detail = proof ?? (state === 'dead' ? death.cause ?? 'Minecraft recorded Acacia’s death.'
        : stopped ? operatorStop.message : runtimeFailure?.message ?? error ?? run.detail ?? 'Attempt ended before a verified outcome.');
      if (!proof && state === 'incomplete' && runtimeFailure && !lifecycle.signal.aborted) {
        if (!resourcesReleased) detail += ' Docker did not release the previous world resources.';
        else if (!agentSettled) detail += ' The previous Pi session did not stop.';
        else if (!savedPlayer || !(savedPlayer.health > 0 && savedPlayer.health <= 20)) detail += ' The Java save did not confirm a surviving player.';
        else if (!canRecover()) detail += ' Automatic recovery reached its retry limit.';
      }
      if (hasManifest) {
        if (runtimeFailure) record('runtime_interrupted', { failure: runtimeFailure, resumeEligible, savedWorld });
        const temporary = join(directory, 'result.json.tmp');
        await writeFile(temporary, JSON.stringify({
          state, detail, death, player: run.player, runtimeFailure, runtimeRestarts: run.runtimeRestarts,
          cleanupError: state !== 'incomplete' ? error : undefined,
        }, null, 2));
        await rename(temporary, join(directory, 'result.json'));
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
