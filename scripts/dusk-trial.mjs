import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, globSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cases from './dusk-cases.json' with { type: 'json' };

const repo = fileURLToPath(new URL('..', import.meta.url));
const labs = join(repo, 'mine-ai-mcp/node_modules/mine-labs');
const server = join(labs, 'src/server/server.ts');
const jar = join(homedir(), '.mine-labs/servers/1.21.4/server.jar');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const image = process.env.MINE_LABS_IMAGE ?? 'local/mine-labs-runner:visual-jdk-bun14-git';

export function environment() {
  const jarHash = createHash('sha1').update(readFileSync(jar)).digest('hex');
  if (jarHash !== '4707d00eb834b446575d89a61a11b5d548d8c001') throw new Error('Unexpected Java 1.21.4 jar.');
  const runner = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { encoding: 'utf8' }).trim();
  const hash = createHash('sha256');
  for (const path of ['scripts/dusk-cases.json', 'scripts/dusk-trial.mjs', 'mine-ai-mcp/tests/minecraft/dusk-client.mjs',
    'src/action-wait.mjs', 'src/dusk.mjs', 'mine-ai-mcp/bun.lock', ...globSync(['mine-ai-mcp/src/**/*.ts',
      'mine-ai-mcp/node_modules/mine-labs/src/**/*.ts'], { cwd: repo }).sort()]) {
    hash.update(path + '\0').update(readFileSync(join(repo, path)));
  }
  return { runner, jarHash, harness: hash.digest('hex') };
}

export function scenario(index, policy) {
  const { id, pos, seed, clock, nearest, herd, request, inventory, food, saturation } = cases[index];
  const mob = request.hunt.mob_name;
  const [x, , z] = pos;
  const [dx, dy, dz] = nearest.map((value, i) => value - pos[i]);
  const distance = Math.hypot(dx, dy, dz);
  const angle = Math.atan2(dz, dx);
  const commands = ['tp @e[type=' + mob + '] 8192 72 8192', 'time set ' + clock, 'gamerule doDaylightCycle true'];
  for (let i = 0; i < herd; i++) {
    const group = Math.floor(i / 3);
    const radius = Math.hypot(dx, dz) + 7 * group + (i % 3) * 2;
    const phi = angle + [0, 0.55, -0.72, 1.24, -1.47, 2.25, -2.5][group];
    const column = [(x + radius * Math.cos(phi)).toFixed(2), 0, (z + radius * Math.sin(phi)).toFixed(2)].join(' ');
    commands.push('execute positioned ' + column + ' positioned over motion_blocking_no_leaves run summon ' + mob + ' ~ ~ ~ {PersistenceRequired:1b,Tags:["dusk_herd"]}');
  }
  const who = 'Acacia';
  return { name: 'dusk-' + id, minecraft: { version: '1.21.4' },
    world: { type: 'default', seed, structures: true, difficulty: 'hard', time: 6000,
      gamerules: { doDaylightCycle: false, doMobSpawning: true, keepInventory: false } },
    players: [{ name: who, pos, food, saturation, inventory: Object.entries(inventory).map(([item, count]) => ({ item, count })) }],
    client: { command: 'bun', cwd: '/project/mine-ai-mcp/tests/minecraft', args: ['dusk-client.mjs'] },
    tick: ['gamemode spectator @a[name=!Acacia,gamemode=!spectator]',
      'execute if score #clock ml_schedule matches 1..106 run tp @e[type=' + mob + ',tag=!dusk_herd] 8192 72 8192'],
    schedule: [{ afterTicks: 100, run: commands }],
    params: { policy, request, clock, distance, herd },
    goal: { kind: 'all', timeout: 180, goals: [
      { kind: 'hasItem', who, item: 'cooked_' + request.hunt.drop_name, count: 1 },
      { kind: 'hasItem', who, item: 'diamond', count: 1 }, { kind: 'health', who, health: 12 },
      { kind: 'survive', who, seconds: 1 }, { kind: 'completion', who },
    ] } };
}

export async function runTrial(out, index, policy, env) {
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out, 'scenario.yaml'), JSON.stringify(scenario(index, policy), null, 2));
  const base = read(server);
  const overlay = base.replace('"online-mode=false",', '"online-mode=false", "hardcore=true",');
  if (overlay === base) throw new Error('Mine Labs properties changed.');
  writeFileSync(join(out, 'server.ts'), overlay);
  const log = openSync(join(out, 'trial.log'), 'wx');
  const name = 'acacia-' + createHash('sha256').update(out).digest('hex').slice(0, 20);
  const child = spawn('docker', ['run', '--rm', '--name', name, '--network', 'none', '--cpus', '3', '--memory', '4g',
    '--user', process.getuid() + ':' + process.getgid(), '-e', 'HOME=/tmp', '-e', 'MINE_LABS_HOME=/cache',
    '-e', 'MINE_LABS_RUNTIME_HOME=/out/cache', '-v', join(repo, 'mine-ai-mcp') + ':/project/mine-ai-mcp:ro',
    '-v', join(repo, 'src') + ':/project/src:ro', '-v', join(homedir(), '.mine-labs/servers/1.21.4') + ':/cache/servers/1.21.4:ro',
    '-v', out + ':/out', '-v', join(out, 'server.ts') + ':/project/mine-ai-mcp/node_modules/mine-labs/src/server/server.ts:ro',
    '-w', '/project/mine-ai-mcp', '--entrypoint', 'bun', env.runner, 'node_modules/mine-labs/bin/mine-labs.mjs',
    'run', '/out/scenario.yaml', '--jobs', '1', '--repeat', '1', '--isolated', '--out', '/out'], { stdio: ['ignore', log, log] });
  closeSync(log);
  const timer = setTimeout(() => spawn('docker', ['stop', '--time', '5', name]), 300_000);
  try {
    await new Promise((done, reject) => child.once('error', reject).once('close', done));
  } finally { clearTimeout(timer); }
  return readTrial(out, index, policy);
}

export function readTrial(out, index, policy) {
  const folders = globSync(join(out, 'runs/*'));
  if (folders.length !== 1) throw new Error('Missing or duplicate trial.');
  const dir = folders[0];
  const result = json(join(dir, 'results.json'));
  const first = json(join(dir, 'artifacts/initial.json'));
  const last = path => globSync(join(dir, 'artifacts', path + '.json')).map(json)[0];
  const final = last('final');
  const error = last('error');
  const spec = scenario(index, policy);
  const died = result.goal?.children?.[3]?.state !== 'passed' && result.runtimeMs > 2000;
  const valid = !error && first.hardcore && first.policy === policy && first.plan &&
    result.scenario === 'scenario' && isDeepStrictEqual(json(join(out, 'scenario.yaml')), spec) && ['pass', 'timeout', 'fail'].includes(result.outcome) &&
    result.goal?.children?.length === 5 && (final || result.outcome === 'timeout' || died);
  if (!valid) throw new Error(error?.message ?? 'Incomplete or invalid Mine Labs evidence');
  const pass = result.outcome === 'pass' && result.goal.children.every(child => child.state === 'passed') &&
    final?.idle === true && final.steps.length === 3 && final.steps.every(step => step.state === 'settled');
  return { id: cases[index].id, policy, pass, died, seconds: Math.ceil(result.runtimeMs / 1000),
    count: first.plan.objective.hunt.count, at: first.tick, goals: result.goal.children.map(child => child.detail),
    health: final?.health, y: final?.position?.y };
}
