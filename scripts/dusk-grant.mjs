import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { climb } from './climb-dusk.mjs';
import { environment } from './dusk-trial.mjs';
import cases from './dusk-cases.json' with { type: 'json' };

export async function grant(report, release, now) {
  if (!/^[a-f0-9]{40}$/.test(release) || report.errors !== 0 || report.decision !== 'trial') {
    throw new Error('No tested policy available for this release.');
  }
  const replay = await climb(async (index, policy) => {
    const matches = report.evidence.filter(row => row.id === cases[index].id && row.policy === policy);
    if (matches.length !== 1) throw new Error('Missing or duplicate paired evidence.');
    return matches[0];
  });
  if (replay.decision !== 'trial' || replay.policy !== report.policy || replay.work !== report.evidence.length ||
      !isDeepStrictEqual(replay.summary, report.summary)) throw new Error('The paired evidence does not support this policy.');
  const campaign = 'dusk-' + createHash('sha256').update(JSON.stringify(report)).digest('hex').slice(0, 16);
  return { campaign, release, policy: replay.policy, limit: 1, claims: [], deadline: new Date(now + 90 * 60_000).toISOString() };
}

if (import.meta.main) {
  const [, , directory, release, ...extra] = process.argv;
  if (!directory || extra.length || !/^[a-f0-9]{40}$/.test(release ?? '')) {
    throw new Error('Usage: node scripts/dusk-grant.mjs <completed-study> <full-release-commit>');
  }
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const report = JSON.parse(readFileSync(join(directory, 'decision.json')));
  if (!isDeepStrictEqual(report.env, environment())) throw new Error('Test environment changed.');
  const budget = await grant(report, release, Date.now());
  const files = ['src/dusk.mjs', 'src/dusk-dispatch.mjs', 'src/pi.mjs', 'src/action-wait.mjs',
    'scripts/dusk-cases.json', 'scripts/dusk-trial.mjs', 'scripts/climb-dusk.mjs',
    'mine-ai-mcp/bun.lock', 'mine-ai-mcp/tests/minecraft/dusk-client.mjs',
    ...globSync('mine-ai-mcp/src/**/*.ts', { cwd: repo })];
  const expected = execFileSync('git', ['ls-tree', '-r', '--format=%(objectname) %(path)', release, '--', ...files],
    { cwd: repo, encoding: 'utf8' }).trim().split('\n');
  const hashes = new Map(expected.map(line => [line.slice(41), line.slice(0, 40)]));
  for (const file of files) {
    const body = readFileSync(join(repo, file));
    const hash = createHash('sha1').update('blob ' + body.length + '\0').update(body).digest('hex');
    if (hash !== hashes.get(file)) throw new Error('Release differs from tested code at ' + file);
  }
  writeFileSync(join(directory, 'live-budget.json'), JSON.stringify(budget, null, 2), { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify(budget));
}
