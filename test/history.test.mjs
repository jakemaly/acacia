import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conversation, piSessionFile, savedRuns } from '../src/history.mjs';

test('saved run and conversation retain older messages and keep internal Pi messages private', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-history-'));
  const id = 'abcdef123456';
  const directory = join(root, id);
  try {
    await mkdir(directory);
    await writeFile(join(directory, 'run.json'), '{"seed":"97996358","model":"gpt-6.1-terra","forkWorkingTree":"dirty"}');
    await writeFile(join(directory, 'result.json'), JSON.stringify({
      state: 'incomplete', detail: 'Early final answer', stage: { id: 'stronghold', label: 'Reach the End' },
    }));
    const entries = [
      { message: { role: 'system', content: 'internal' } },
      ...Array.from({ length: 80 }, (_, index) => ({ message: {
        role: 'assistant', timestamp: index, content: [
          { type: 'text', text: `Reply ${index} ${'⛏'.repeat(index === 40 ? 30_000 : 1)}` },
          { type: 'thinking', thinking: 'internal reasoning' },
        ],
      } })),
    ];
    await writeFile(join(directory, '2026-11-13T04-52-26-299Z_01a1d33f-f43a-76af-9db0-c84c6ee95f8e.jsonl'),
      entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    const latest = await conversation(directory);
    const older = await conversation(directory, latest.before);
    assert.deepEqual([...older.messages, ...latest.messages].map(message => message.timestamp), Array.from({ length: 80 }, (_, i) => i));
    assert.equal(latest.messages[0].text, `Reply 40 ${'⛏'.repeat(30_000)}`);
    assert.equal(JSON.stringify(latest.messages).includes('internal reasoning'), false);
    const [saved] = await savedRuns(root);
    assert.deepEqual(saved.stage, { id: 'stronghold', label: 'Reach the End' });
    assert.deepEqual({ id: saved.id, state: saved.state, forkWorkingTree: saved.runtime.forkWorkingTree },
      { id, state: 'incomplete', forkWorkingTree: 'dirty' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('conversation paginates through a resumed Pi session on the same timeline', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-sessions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = ['2026-11-13T04-52-26-299Z_aabb.jsonl', '2026-11-13T04-53-26-299Z_ccdd.jsonl'];
  for (let i = 0; i < sessions.length; i++) {
    const lines = Array.from({ length: 30 }, (_, n) => JSON.stringify({ message: {
      role: 'assistant', timestamp: 30 * i + n, content: [{ type: 'text', text: `Session ${i + 1}` }],
    } }));
    await writeFile(join(directory, sessions[i]), `${lines.join('\n')}\n`);
  }
  assert.equal(await piSessionFile(directory), sessions[1]);
  const latest = await conversation(directory);
  const older = await conversation(directory, latest.before);
  const messages = [...older.messages, ...latest.messages];
  assert.equal(latest.messages.length, 40);
  assert.equal(older.before, null);
  assert.deepEqual(messages.map(message => message.timestamp), Array.from({ length: 60 }, (_, i) => i));
  assert.deepEqual(messages.map(message => message.offset), [...new Set(messages.map(message => message.offset))].sort((a, b) => a - b));
});

test('saved runs expose monorepo image provenance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-history-'));
  try {
    const directory = join(root, '123456abcdef');
    await mkdir(directory);
    await writeFile(join(directory, 'run.json'), JSON.stringify({
      imageDigest: 'sha256:image', sourceCommit: 'abc123', sourceWorkingTree: 'dirty', sourceDigest: 'snapshot',
    }));
    const [run] = await savedRuns(root);
    assert.deepEqual({
      image: run.runtime.imageDigest,
      commit: run.runtime.sourceCommit,
      workingTree: run.runtime.sourceWorkingTree,
      source: run.runtime.sourceDigest,
    }, { image: 'sha256:image', commit: 'abc123', workingTree: 'dirty', source: 'snapshot' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the run archive lists playable local resume segments in capture order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-archive-segments-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'abcdef123456');
  const recording = join(directory, 'recording');
  await mkdir(join(recording, 'segments'), { recursive: true });
  await writeFile(join(directory, 'run.json'), '{}');
  await writeFile(join(recording, 'recording.webm'), 'legacy original without a status file');
  for (const [id, state, startedAt] of [
    ['be2d873acfe2', 'complete', '2026-12-06T04:00:00.000Z'],
    ['2be2d873acfe', 'complete', '2026-12-06T04:35:00.000Z'],
    ['3be2d873acfe', 'recording', '2026-12-06T04:40:00.000Z'],
    ['4be2d873acfe', 'complete', '2026-12-06T04:45:00.000Z'],
    ['5be2d873acfe', null, '2026-12-06T04:50:00.000Z'],
  ]) {
    const segment = join(recording, 'segments', id);
    await mkdir(segment);
    await writeFile(join(segment, 'recording.json'), JSON.stringify(state === null ? null : { state, startedAt }));
    if (id !== '4be2d873acfe') await writeFile(join(segment, 'recording.webm'), 'resumed footage');
  }
  const [saved] = await savedRuns(root);
  assert.deepEqual(saved.recording, { original: true, segments: ['be2d873acfe2', '2be2d873acfe'] });
});
