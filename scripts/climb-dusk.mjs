import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { environment, readTrial, runTrial, scenario } from './dusk-trial.mjs';
import cases from './dusk-cases.json' with { type: 'json' };

const development = [0, 1, 2];
const confirmation = [3, 4];
const variants = ['dusk-v1', 'dusk-v2'];
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

export function compare(pairs) {
  const wins = pairs.filter(({ control, candidate }) => candidate.pass && !control.pass).length;
  const losses = pairs.filter(({ control, candidate }) => control.pass && !candidate.pass).length;
  const deaths = pairs.filter(({ candidate }) => candidate.died).length;
  const score = side => {
    const times = pairs.map(pair => pair[side].pass ? pair[side].seconds : 180).sort((a, b) => a - b);
    return { completed: pairs.filter(pair => pair[side].pass).length,
      medianSecondsCapped: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2 };
  };
  return { pairs: pairs.length, wins, losses, deaths, control: score('control'), candidate: score('candidate') };
}

function better(pairs) {
  const { wins, losses, deaths } = compare(pairs);
  return wins > 0 && !losses && !deaths;
}

export async function climb(measure) {
  const train = [], evidence = [];
  let work = 0;
  const cache = new Map();
  async function one(index, policy) {
    const id = cases[index].id;
    const key = id + '-' + policy;
    if (cache.has(key)) return cache.get(key);
    if (++work > 13) throw new Error('Study exhausted.');
    const sequence = work - 1;
    const receipt = await measure(index, policy);
    const expected = policy === 'control' ? cases[index].request.hunt.count : policy === 'dusk-v1' ? 3 : 1;
    if (receipt?.id !== id || receipt.policy !== policy || receipt.count !== expected ||
        typeof receipt.pass !== 'boolean' || typeof receipt.died !== 'boolean' || !Number.isFinite(receipt.seconds) ||
        receipt.seconds <= 0 || (receipt.pass && receipt.died)) throw new Error('Invalid trial receipt for ' + key);
    evidence[sequence] = JSON.parse(JSON.stringify(receipt));
    cache.set(key, receipt);
    return receipt;
  }
  async function evaluate(indices, policy) {
    const pairs = [];
    for (const index of indices) {
      const order = index % 2 ? [policy, 'control'] : ['control', policy];
      const attempts = await Promise.allSettled(order.map(arm => one(index, arm)));
      const failed = attempts.find(attempt => attempt.status === 'rejected');
      if (failed) throw failed.reason;
      const control = await one(index, 'control'), candidate = await one(index, policy);
      pairs.push({ control, candidate });
    }
    return pairs;
  }
  for (const policy of variants) {
    const pairs = await evaluate(development, policy);
    train.push({ policy, ...compare(pairs) });
    if (!better(pairs)) continue;
    const heldOut = await evaluate(confirmation, policy);
    const summary = compare([...pairs, ...heldOut]);
    const passed = better(heldOut) && summary.wins >= 2 && summary.pairs >= 5;
    return { decision: passed ? 'trial' : 'hold', ...(passed && { policy }), work, errors: 0,
      train, confirmation: compare(heldOut), summary, evidence };
  }
  return { decision: 'hold', work, errors: 0, train, evidence };
}

function missedSetup(out) {
  const [error] = globSync(join(out, 'runs/*/artifacts/error.json'));
  if (!error || read(error).message !== 'Unmatched starting state') return false;
  const files = globSync(join(out, 'runs/*/artifacts/bot-data/*/bots/*/bot-data.sqlite'));
  if (files.length !== 1) return false;
  const db = new DatabaseSync(files[0], { readOnly: true });
  try {
    const calls = db.prepare('SELECT action_name FROM action_requests').all();
    return calls.length === 1 && calls[0].action_name === 'view_status';
  } finally { db.close(); }
}

function launches(root) {
  return globSync(join(root, '[0-4]-*'), { withFileTypes: true }).filter(entry => entry.isDirectory()).length;
}

export async function study(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stamp = join(root, 'environment.json');
  const env = environment();
  if (!existsSync(stamp)) save(stamp, env);
  if (!isDeepStrictEqual(read(stamp), env)) throw new Error('Study environment changed.');
  const previous = join(root, 'decision.json');
  const unmatched = [];
  const report = await climb(async (index, policy) => {
    const out = join(root, index + '-' + policy);
    async function run(path) {
      if (existsSync(path)) {
        if (!isDeepStrictEqual(read(join(path, 'scenario.yaml')), scenario(index, policy))) throw new Error('Scenario changed.');
        return readTrial(path, index, policy);
      }
      if (existsSync(previous) || launches(root) >= 13) throw new Error('No further trial authorized.');
      const receipt = await runTrial(path, index, policy, env);
      console.error(JSON.stringify(receipt));
      return receipt;
    }
    try { return await run(out); }
    catch (error) {
      if (!missedSetup(out)) throw error;
      unmatched.push(index + '-' + policy);
      return run(out + '-retry');
    }
  });
  if (!isDeepStrictEqual(environment(), env)) throw new Error('Study changed while running.');
  const path = join(root, 'decision.json');
  const decision = { ...report, launches: launches(root), unmatched: unmatched.sort(), env };
  if (!existsSync(path)) save(path, decision);
  if (!isDeepStrictEqual(read(path), decision)) throw new Error('Saved evidence changed.');
  return decision;
}

if (import.meta.main) {
  const [, , directory, ...extra] = process.argv;
  if (!directory || extra.length) throw new Error('Usage: node scripts/climb-dusk.mjs <study-directory>');
  const root = resolve(directory);
  try {
    const { evidence, ...report } = await study(root);
    console.log(JSON.stringify(report));
  } catch (error) {
    console.log(JSON.stringify({ decision: 'hold', launches: launches(root), errors: 1, reason: error.message }));
    process.exitCode = 1;
  }
}
