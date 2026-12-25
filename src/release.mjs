import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);
const sources = ['src', 'web', 'deploy', 'mine-ai-mcp', 'scripts', 'fixtures', 'package.json', 'package-lock.json'];
const secretFile = name => /^\.env(?:\.|$)/i.test(name) || /^(?:auth|credentials)\.json$/i.test(name) || /\.(?:pem|key)$/i.test(name);
const selectedPath = root => join(root, 'acacia-release.json');
export const releaseTrees = root => join(root, 'modal-releases', 'trees');

function validateRelease(release) {
  if (!/^[a-f0-9]{40}$/.test(release?.commit ?? '') || !/^[a-f0-9]{64}$/.test(release?.digest ?? '') ||
      !/^sha256:[a-f0-9]{64}$/.test(release?.localImage ?? '')) throw new Error('Invalid Acacia release selection.');
  return { commit: release.commit, digest: release.digest, localImage: release.localImage };
}

async function releaseSelection(root) {
  const selected = await readFile(selectedPath(root), 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!selected) return;
  if (selected.version !== 1) throw new Error('Unsupported Acacia release selection.');
  return { current: validateRelease(selected.current), previous: selected.previous && validateRelease(selected.previous) };
}

function hashFile(hash, path, mode, content) {
  hash.update(`${Buffer.byteLength(path)}:${path}:${mode}:${content.length}:`);
  hash.update(content);
}

async function verifyTree(path, commit, digest) {
  const files = [];
  for (const name of sources) {
    const source = join(path, name);
    const info = await lstat(source).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info) continue;
    if (info.isFile()) { files.push(name); continue; }
    if (!info.isDirectory()) throw new Error(`Unexpected path in the promoted release: ${name}.`);
    for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const location = relative(path, join(entry.parentPath, entry.name));
      if (!entry.isFile()) throw new Error(`Unexpected path in the promoted release: ${location}.`);
      files.push(location);
    }
  }
  const hash = createHash('sha256').update(`acacia-commit:${commit}\n`);
  for (const file of files.sort()) {
    const source = join(path, file);
    const info = await lstat(source);
    if (!info.isFile()) throw new Error(`Unexpected path in the promoted release: ${file}.`);
    hashFile(hash, file, info.mode & 0o111 ? 0o755 : 0o644, await readFile(source));
  }
  if (hash.digest('hex') !== digest) throw new Error('The cached Acacia source differs from the promoted release.');
}

export async function selectedRelease({ root, repo }) {
  const selection = await releaseSelection(root);
  if (!selection) return;
  const selected = selection.current;
  const path = join(releaseTrees(root), selected.digest);
  const info = await lstat(join(path, 'package.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info?.isFile()) {
    const restored = await snapshotRelease({ repo, output: releaseTrees(root), ref: selected.commit });
    if (restored.digest !== selected.digest) throw new Error('Restored source differs from the promoted release.');
  }
  await verifyTree(path, selected.commit, selected.digest);
  return { ...selected, path, workingTree: 'clean' };
}

export async function setReleaseSelection(root, release, verify = async () => {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lockId = createHash('sha256').update(await realpath(root)).digest('hex');
  const lock = createServer(socket => socket.destroy());
  await new Promise((ready, reject) => lock.once('error', reject).listen(`\0acacia-release-${lockId}`, ready)).catch(error => {
    if (error.code === 'EADDRINUSE') throw new Error('Another Acacia release change is in progress. Try again after it finishes.');
    throw error;
  });
  const temporary = join(root, `.acacia-release-${randomUUID()}`);
  try {
    const selected = await releaseSelection(root);
    const current = release ? validateRelease(release) : selected?.previous;
    if (!current) throw new Error('There is no previous release to restore.');
    await verify(current);
    if (current.digest === selected?.current.digest && current.localImage === selected.current.localImage) return current;
    const previous = current.digest === selected?.current.digest ? selected.previous : selected?.current;
    await writeFile(temporary, JSON.stringify({ version: 1, current, previous }), { mode: 0o600 });
    await rename(temporary, selectedPath(root));
    return current;
  } finally {
    await new Promise(resolve => lock.close(resolve));
    await rm(temporary, { force: true });
  }
}

export async function snapshotRelease({ repo, output, ref }) {
  repo = resolve(repo);
  output = resolve(output);
  const args = { cwd: repo, maxBuffer: 32 * 1024 * 1024 };
  const { stdout: revision } = await git('git', ['rev-parse', '--verify', '--end-of-options', `${ref ?? 'HEAD'}^{commit}`], args);
  const commit = revision.trim();
  const [{ stdout: files }, changes] = await Promise.all([
    git('git', ref ? ['ls-tree', '-rz', '--full-tree', commit, '--', ...sources]
      : ['ls-files', '-co', '--exclude-standard', '-z', '--', ...sources], args),
    ref ? null : git('git', ['status', '--porcelain', '--untracked-files=all', '--', ...sources], args),
  ]);
  const entries = new Map();
  for (const entry of files.split('\0').filter(Boolean)) {
    if (!ref) { entries.set(entry, null); continue; }
    const split = entry.indexOf('\t');
    const [mode, type, object] = entry.slice(0, split).split(' ');
    const path = entry.slice(split + 1);
    if (secretFile(basename(path))) continue;
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`Release source is not a regular file: ${path}`);
    entries.set(path, { mode: mode === '100755' ? 0o755 : 0o644, object });
  }
  async function load(path) {
    const pinned = entries.get(path);
    if (pinned) {
      const { stdout: content } = await git('git', ['cat-file', 'blob', pinned.object], { ...args, encoding: 'buffer' });
      return { path, content, mode: pinned.mode };
    }
    const source = join(repo, path);
    let info;
    try { info = await lstat(source); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!info.isFile()) throw new Error(`Release source is not a regular file: ${path}`);
    return { path, content: await readFile(source), mode: info.mode & 0o111 ? 0o755 : 0o644 };
  }
  await mkdir(output, { recursive: true, mode: 0o700 });
  const temporary = join(output, `.building-${randomUUID()}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    const hash = createHash('sha256');
    if (ref) hash.update(`acacia-commit:${commit}\n`);
    const paths = [...entries.keys()].filter(path => !secretFile(basename(path))).sort();
    for (let index = 0; index < paths.length; index += 12) {
      const loaded = await Promise.all(paths.slice(index, index + 12).map(load));
      for (const { path, mode, content } of loaded.filter(Boolean)) {
        hashFile(hash, path, mode, content);
        const destination = join(temporary, path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, content, { mode });
        await chmod(destination, mode);
      }
    }
    const digest = hash.digest('hex');
    const destination = join(output, digest);
    try { await rename(temporary, destination); } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      if (ref) await verifyTree(destination, commit, digest);
    }
    return { path: destination, digest, commit, workingTree: changes?.stdout.trim() ? 'dirty' : 'clean' };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
