import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { recoverInterruptedRecordings, serveRecording } from '../src/recordings.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'acacia-recording-'));
  const run = join(root, 'abcdef123456');
  const directory = join(run, 'recording');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'recording.webm'), '0123456789');
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    void serveRecording(root, url.searchParams.get('id'), request, response,
      url.searchParams.has('segment') ? url.searchParams.get('segment') : undefined);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/recording?id=abcdef123456`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return { root, directory, url };
}

test('streams WebM recordings and supports byte ranges for browser playback', async t => {
  const { url } = await fixture(t);
  const whole = await fetch(url);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'video/webm');
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal(await whole.text(), '0123456789');

  const range = await fetch(url, { headers: { range: 'bytes=2-5' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await range.text(), '2345');
});

test('supports HEAD and rejects invalid ranges without streaming a body', async t => {
  const { url } = await fixture(t);
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '10');
  assert.equal(await head.text(), '');

  const range = await fetch(url, { headers: { range: 'bytes=30-40' } });
  assert.equal(range.status, 416);
  assert.equal(range.headers.get('content-range'), 'bytes */10');
});

test('validates run IDs and refuses symlinked recording files', async t => {
  const { root, directory, url } = await fixture(t);
  const invalid = await fetch(url.replace('abcdef123456', '../outside'));
  assert.equal(invalid.status, 400);

  await rm(join(directory, 'recording.webm'));
  await symlink('/etc/passwd', join(directory, 'recording.webm'));
  const symlinked = await fetch(url);
  assert.equal(symlinked.status, 404);

  const missing = await fetch(`http://127.0.0.1:${new URL(url).port}/api/recording?id=123456abcdef`);
  assert.equal(missing.status, 404);
  await rm(root, { recursive: true, force: true });
});

test('streams the selected completed resume segment without falling back to the original', async t => {
  const { directory, url } = await fixture(t);
  const segment = '5fedcba12345';
  const path = join(directory, 'segments', segment);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'recording.webm'), 'resumed-clip');
  await writeFile(join(path, 'recording.json'), '{"state":"complete"}');
  const range = await fetch(`${url}&segment=${segment}`, { headers: { range: 'bytes=8-11' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 8-11/12');
  assert.equal(await range.text(), 'clip');
  const head = await fetch(`${url}&segment=${segment}`, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), '12');
  assert.equal((await fetch(`${url}&segment=abcdefabcdef`)).status, 404);
  await writeFile(join(path, 'recording.json'), '{"state":"recording"}');
  assert.equal((await fetch(`${url}&segment=${segment}`)).status, 404);
  assert.equal(await (await fetch(url)).text(), '0123456789');
});

test('rejects traversal and symlinked segment directories as well as symlinked videos', async t => {
  const { root, directory, url } = await fixture(t);
  const storage = join(directory, 'segments');
  const elsewhere = join(root, 'outside');
  await mkdir(storage);
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, 'recording.webm'), 'outside archive');
  await writeFile(join(elsewhere, 'recording.json'), '{"state":"complete"}');
  assert.equal((await fetch(`${url}&segment=${encodeURIComponent('../outside')}`)).status, 400);
  await symlink(elsewhere, join(storage, '1f5bedabcde1'), 'dir');
  assert.equal((await fetch(`${url}&segment=1f5bedabcde1`)).status, 404);
  await mkdir(join(storage, '2f5bedabcde2'));
  await writeFile(join(storage, '2f5bedabcde2', 'recording.json'), '{"state":"complete"}');
  await symlink(join(elsewhere, 'recording.webm'), join(storage, '2f5bedabcde2', 'recording.webm'));
  assert.equal((await fetch(`${url}&segment=2f5bedabcde2`)).status, 404);
  await rm(storage, { recursive: true });
  await mkdir(join(elsewhere, '1f5bedabcde1'));
  await writeFile(join(elsewhere, '1f5bedabcde1', 'recording.webm'), 'outside archive');
  await writeFile(join(elsewhere, '1f5bedabcde1', 'recording.json'), '{"state":"complete"}');
  await symlink(elsewhere, storage, 'dir');
  assert.equal((await fetch(`${url}&segment=1f5bedabcde1`)).status, 404);
});

test('boot recovery preserves completed recordings and promotes a finalized resumed file after an interrupted status write', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-recover-recording-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, 'abcdef123456', 'recording');
  const resumed = join(original, 'segments', '111111111111');
  const outside = join(root, 'outside');
  await mkdir(resumed, { recursive: true });
  await mkdir(outside);
  await symlink(outside, join(original, 'segments', '222222222222'), 'dir');
  await writeFile(join(original, 'recording.webm'), 'original');
  const complete = '{"state":"complete","finishedAt":"2026-12-06T04:00:00.000Z"}';
  await writeFile(join(original, 'recording.json'), complete);
  await writeFile(join(resumed, 'recording.webm'), 'resumed finalized clip');
  await writeFile(join(resumed, 'recording.json'), 'null');
  await writeFile(join(resumed, 'recording.part.webm'), 'intermediate');
  await writeFile(join(outside, 'recording.webm'), 'outside the run');
  await writeFile(join(outside, 'recording.json'), 'null');

  await recoverInterruptedRecordings(root);

  assert.equal(await readFile(join(original, 'recording.json'), 'utf8'), complete);
  assert.equal(await readFile(join(resumed, 'recording.webm'), 'utf8'), 'resumed finalized clip');
  const status = JSON.parse(await readFile(join(resumed, 'recording.json'), 'utf8'));
  assert.equal(status.state, 'complete');
  assert.equal(status.recovered, true);
  await assert.rejects(readFile(join(resumed, 'recording.part.webm')), { code: 'ENOENT' });
  assert.equal(await readFile(join(outside, 'recording.json'), 'utf8'), 'null');
});
