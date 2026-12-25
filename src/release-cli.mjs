import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { releaseTrees, selectedRelease, setReleaseSelection, snapshotRelease } from './release.mjs';

const execute = promisify(execFile);
const prefix = 'org.opencontainers.image.acacia-';
const python = `import sys
sys.path.insert(0, sys.argv[1])
from modal_release import build_context
sys.stdout.buffer.write(build_context(sys.argv[2], sys.argv[3])[0])`;

async function inspect(image, release) {
  const { stdout } = await execute('docker', ['image', 'inspect', image], { timeout: 10_000 });
  const [result] = JSON.parse(stdout);
  const labels = result?.Config?.Labels;
  if (labels?.[prefix + 'revision'] !== release.commit || labels[prefix + 'working-tree'] !== 'clean' ||
      labels[prefix + 'source-digest'] !== release.digest || !/^sha256:[a-f0-9]{64}$/.test(result.Id ?? '')) {
    throw new Error('The local image does not match the committed release. Build it before promoting.');
  }
  return { ...release, localImage: result.Id };
}

async function build(release, image) {
  const directory = await mkdtemp(join(dirname(release.path), '.build-context-'));
  try {
    const { stdout } = await execute('python3', ['-c', python, join(release.path, 'deploy'), release.path, release.commit],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    const archive = join(directory, 'context.tar');
    await writeFile(archive, stdout, { mode: 0o600 });
    await execute('tar', ['-xf', archive, '-C', directory]);
    await rm(archive);
    try {
      await execute('docker', ['build', '--file', join(directory, 'deploy', 'Dockerfile'), '--tag', image,
        '--build-arg', 'MINE_AI_FORK_REPOSITORY=https://github.com/jakemaly/acacia',
        '--build-arg', `MINE_AI_FORK_COMMIT=${release.commit}`, '--build-arg', 'MINE_AI_FORK_WORKING_TREE=clean',
        '--build-arg', `ACACIA_SOURCE_COMMIT=${release.commit}`, '--build-arg', 'ACACIA_SOURCE_WORKING_TREE=clean',
        '--build-arg', `ACACIA_SOURCE_DIGEST=${release.digest}`, directory], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) { throw new Error(String(error.stderr || error.message).trim().slice(-3000)); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function releaseCommand(root, repo, command, ref) {
  if (command === 'status' && !ref) return await selectedRelease({ root, repo }) ?? { state: 'unpromoted' };
  if (command === 'rollback' && !ref) return setReleaseSelection(root, undefined, release => inspect(release.localImage, release));
  if (!['build', 'promote'].includes(command)) throw new Error('Usage: npm run release -- build|promote [commit], status, or rollback.');
  const release = await snapshotRelease({ repo, output: releaseTrees(root), ref: ref ?? 'HEAD' });
  if (command === 'promote') {
    const protocol = await readFile(join(release.path, 'deploy', 'release-protocol'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (protocol.trim() !== '1') throw new Error('This commit does not support the promoted local runtime contract.');
  }
  const image = `minecraft-mine-ai:release-${release.digest}`;
  if (command === 'build') await build(release, image);
  const ready = await inspect(image, release);
  return command === 'promote' ? setReleaseSelection(root, ready, selected => inspect(selected.localImage, selected)) : ready;
}

const [command, ref, ...rest] = process.argv.slice(2);
const root = resolve(process.env.MINECRAFT_RUNS ?? join(homedir(), '.local/share/mine-ai'));
const repo = fileURLToPath(new URL('..', import.meta.url));
try {
  if (rest.length) throw new Error('Choose one commit for the release.');
  console.log(JSON.stringify(await releaseCommand(root, repo, command, ref), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
