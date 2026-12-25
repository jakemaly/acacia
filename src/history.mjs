import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readReflection } from './primitives.mjs';
import { listRecordings } from './recordings.mjs';

export const runId = /^[a-f0-9]{12}$/;
const sessionFile = /^\d{4}-\d\d-\d\dT[\d-Z]+_[a-f0-9-]+\.jsonl$/i;

export async function savedRuns(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const runs = await Promise.all(entries.filter(entry => entry.isDirectory() && runId.test(entry.name)).map(async ({ name }) => {
    const directory = join(root, name);
    try {
      const manifest = join(directory, 'run.json');
      const { seed, model, thinkingLevel, hardcore, profile, parent, collectionSession, image, imageDigest,
        forkRepository, forkCommit, forkWorkingTree, sourceCommit, sourceWorkingTree, sourceDigest, jarHash, promptSha256, lab, modal, slot } = JSON.parse(await readFile(manifest, 'utf8'));
      const date = (await stat(manifest)).mtime.toISOString();
      const result = await readFile(join(directory, 'result.json'), 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
        return { state: 'incomplete', interrupted: true, detail: 'The service stopped before recording an outcome.' };
      });
      const reflection = result.state === 'dead' || result.interrupted ? await readReflection(directory).catch(error => {
        if (!(error instanceof SyntaxError)) throw error;
        return { error: 'The saved death review is unreadable.' };
      }) : undefined;
      const recording = modal ? undefined : await listRecordings(root, name);
      return { id: name, date, seed, model, thinkingLevel, hardcore, profile, parent, reflection, collectionSession, modal, slot,
        recording,
        runtime: { image, imageDigest, forkRepository, forkCommit, forkWorkingTree, sourceCommit, sourceWorkingTree, sourceDigest, jarHash, promptSha256, hardcore, profile, model, thinkingLevel },
        death: result.death, interrupted: result.interrupted, state: result.state, detail: result.detail, player: result.player, stage: result.stage,
        lab, labOutcome: result.labOutcome,
        labStopReason: result.stopReason ?? (lab && result.state === 'incomplete' ? 'incomplete' : undefined) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }));
  return runs.filter(Boolean).sort((left, right) => right.date.localeCompare(left.date));
}

export async function piSessionFile(directory) {
  return (await piSessionFiles(directory)).at(-1);
}

export async function piSessionFiles(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && sessionFile.test(entry.name)).map(entry => entry.name).sort();
}

export async function conversation(directory, before) {
  const files = await piSessionFiles(directory);
  let size = 0;
  const sessions = [];
  for (const name of files) {
    const path = join(directory, name);
    const { size: length } = await stat(path);
    sessions.push({ path, offset: size, length });
    size += length;
  }
  const messages = [];
  for (const session of sessions.reverse()) {
    const end = Math.min(before ?? size, session.offset + session.length) - session.offset;
    if (end <= 0) continue;
    const cursor = await readSessionPage(session.path, session.offset, end, messages);
    if (messages.length === 40) return { messages: messages.reverse(), before: cursor || null };
  }
  return { messages: messages.reverse(), before: null };
}

async function readSessionPage(path, fileOffset, end, messages) {
  const handle = await open(path, 'r');
  try {
    let carry = Buffer.alloc(0);
    while (end) {
      const length = Math.min(end, 64 * 1024);
      const start = end - length;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, start);
      const buffer = Buffer.concat([chunk, carry]);
      let lineEnd = buffer.length;
      while (messages.length < 40) {
        const newline = lineEnd ? buffer.lastIndexOf(10, lineEnd - 1) : -1;
        if (newline === -1 && start !== 0) break;
        const offset = start + newline + 1;
        const line = buffer.subarray(newline + 1, lineEnd).toString('utf8');
        if (line) {
          const message = displayMessage(line, fileOffset + offset);
          if (message) messages.push(message);
        }
        lineEnd = newline;
        if (newline < 0) break;
      }
      if (messages.length === 40) return fileOffset + start + lineEnd + 1;
      carry = buffer.subarray(0, lineEnd);
      end = start;
    }
  } finally {
    await handle.close();
  }
}

function displayMessage(line, offset) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  const message = entry.message;
  if (!['user', 'assistant', 'toolResult'].includes(message?.role)) return null;
  const { role, timestamp, toolCallId, toolName, isError, durationMs } = message;
  const blocks = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }];
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const calls = blocks.filter(block => block.type === 'toolCall').map(({ id, name, arguments: args }) => ({ id, name, args }));
  return {
    offset, role, timestamp, text, calls, toolCallId, toolName, isError, durationMs,
    error: message.errorMessage,
  };
}
