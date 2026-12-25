import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseTrees, selectedRelease, setReleaseSelection, snapshotRelease } from '../src/release.mjs';

test('a release captures edited and new source, excludes ignored files, and identifies exact content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-release-test-'));
  const repo = join(root, 'repo');
  const output = join(root, 'releases');
  await mkdir(join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  await writeFile(join(repo, '.gitignore'), 'src/secret.txt\n');
  await writeFile(join(repo, 'src', 'agent.mjs'), 'original\n');
  execFileSync('git', ['-C', repo, 'add', '.gitignore', 'src/agent.mjs']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial']);
  await writeFile(join(repo, 'src', 'agent.mjs'), 'edited\n');
  await writeFile(join(repo, 'src', 'new.mjs'), 'new\n');
  await writeFile(join(repo, 'src', 'secret.txt'), 'secret\n');
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await snapshotRelease({ repo, output });
  assert.equal(first.workingTree, 'dirty');
  assert.equal(await readFile(join(first.path, 'src', 'agent.mjs'), 'utf8'), 'edited\n');
  assert.equal(await readFile(join(first.path, 'src', 'new.mjs'), 'utf8'), 'new\n');
  await assert.rejects(readFile(join(first.path, 'src', 'secret.txt')), { code: 'ENOENT' });
  const same = await snapshotRelease({ repo, output });
  assert.equal(same.digest, first.digest);
  await writeFile(join(repo, 'src', 'agent.mjs'), 'later edit\n');
  const next = await snapshotRelease({ repo, output });
  assert.notEqual(next.digest, first.digest);
  assert.equal(await readFile(join(first.path, 'src', 'agent.mjs'), 'utf8'), 'edited\n');
  const pinned = await snapshotRelease({ repo, output, ref: first.commit });
  assert.equal(pinned.workingTree, 'clean');
  assert.equal(await readFile(join(pinned.path, 'src', 'agent.mjs'), 'utf8'), 'original\n');
  await assert.rejects(readFile(join(pinned.path, 'src', 'new.mjs')), { code: 'ENOENT' });
  assert.equal((await snapshotRelease({ repo, output, ref: 'HEAD' })).digest, pinned.digest);
});

test('the selected release ignores dirty source and rolls back to the previous immutable selection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-release-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  const commit = async text => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ name: text }));
    execFileSync('git', ['-C', repo, 'add', 'package.json']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', text]);
    return snapshotRelease({ repo, output: releaseTrees(root), ref: 'HEAD' });
  };
  execFileSync('git', ['init', '-q', repo]);
  assert.equal(await selectedRelease({ root, repo }), undefined);
  const first = await commit('first');
  const second = await commit('second');
  await setReleaseSelection(root, { ...first, localImage: `sha256:${'1'.repeat(64)}` });
  await setReleaseSelection(root, { ...second, localImage: `sha256:${'2'.repeat(64)}` });
  await writeFile(join(repo, 'package.json'), '{}');
  assert.equal((await selectedRelease({ root, repo })).digest, second.digest);
  await assert.rejects(setReleaseSelection(root, undefined, async () => { throw new Error('Image missing'); }), /Image missing/);
  assert.equal((await selectedRelease({ root, repo })).digest, second.digest);
  await writeFile(join(second.path, 'package.json'), '{}');
  await assert.rejects(selectedRelease({ root, repo }), /differs from the promoted release/);
  await rm(first.path, { recursive: true });
  await setReleaseSelection(root);
  assert.equal((await selectedRelease({ root, repo })).digest, first.digest);
  assert.equal(JSON.parse(await readFile(join(first.path, 'package.json'))).name, 'first');
});

test('a promotion in progress excludes another release writer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-release-concurrency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const descriptor = digit => ({ commit: digit.repeat(40), digest: digit.repeat(64), localImage: `sha256:${digit.repeat(64)}` });
  let validating, resume;
  const begun = new Promise(resolve => { validating = resolve; });
  const hold = new Promise(resolve => { resume = resolve; });
  const first = setReleaseSelection(root, descriptor('a'), () => { validating(); return hold; });
  await begun;
  try { await assert.rejects(setReleaseSelection(root, descriptor('b')), /Another Acacia release change/); }
  finally { resume(); }
  await first;
});

test('Modal bot build context contains only the frozen bot source and deployment inputs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-modal-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'deploy'));
  await mkdir(join(root, 'mine-ai-mcp'), { mode: 0o700 });
  await mkdir(join(root, 'mine-ai-mcp', 'src'), { mode: 0o700 });
  for (const file of ['Dockerfile', 'inside.mjs', 'viewer.mjs', 'recording.mjs',
    'native-camera.mjs', 'native-camera.py', 'native-camera-assets.py',
    'viewer.patch', 'viewer-package.json', 'viewer-package-lock.json']) await writeFile(join(root, 'deploy', file), file);
  await writeFile(join(root, 'mine-ai-mcp', 'src', 'bot.txt'), 'frozen bot', { mode: 0o600 });
  await writeFile(join(root, 'private.txt'), 'should not be shipped');
  const script = fileURLToPath(new URL('../deploy/modal_release.py', import.meta.url));
  const program = `import importlib.util,io,sys,tarfile\nspec=importlib.util.spec_from_file_location('release',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\ndata,digest=m.build_context(sys.argv[2],'a'*40)\nt=tarfile.open(fileobj=io.BytesIO(data));print(t.extractfile('deploy/mine-ai-source/src/bot.txt').read().decode());print(t.extractfile('deploy/mine-ai-source.commit').read().decode().strip());print('private.txt' in t.getnames());print(len(digest));print(oct(t.getmember('deploy/mine-ai-source/src').mode));print(oct(t.getmember('deploy/mine-ai-source/src/bot.txt').mode));print(all('deploy/'+name in t.getnames() for name in ('native-camera.mjs','native-camera.py','native-camera-assets.py')))`;
  const result = execFileSync('python3', ['-c', program, script, root], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(result, ['frozen bot', 'a'.repeat(40), 'False', '64', '0o755', '0o644', 'True']);
});
