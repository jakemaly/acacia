import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startRecording } from '../deploy/recording.mjs';

async function temporaryDirectory() {
  return mkdtemp(join(tmpdir(), 'minecraft-recording-'));
}

test('starts one recorder and finalizes it once if stop arrives during startup', async () => {
  const directory = await temporaryDirectory();
  let starts = 0;
  let stops = 0;
  const recorder = new EventEmitter();
  recorder.stopCapture = () => {
    stops++;
    setImmediate(() => recorder.emit('close', 0));
  };
  try {
    const recording = startRecording({
      directory,
      width: 854, height: 480, framesPerSecond: 18,
      createRecorder: async ({ output, width, height, framesPerSecond }) => {
        starts++;
        assert.deepEqual([width, height, framesPerSecond], [854, 480, 18]);
        await writeFile(output, 'webm');
        return recorder;
      },
    });
    await Promise.all([recording.stop(), recording.stop()]);
    assert.equal(starts, 1);
    assert.equal(stops, 1);

    assert.equal(await readFile(join(directory, 'recording.webm'), 'utf8'), 'webm');
    assert.equal((await readdir(directory)).includes('recording.part.webm'), false);
    assert.equal(JSON.parse(await readFile(join(directory, 'recording.json'), 'utf8')).state, 'complete');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('finalizes when the run controller writes a stop request', async () => {
  const directory = await temporaryDirectory();
  let recorder;
  let stops = 0;
  try {
    const recording = startRecording({
      directory,
      createRecorder: async ({ output }) => {
        await writeFile(output, 'webm');
        recorder = new EventEmitter();
        recorder.stopCapture = () => {
          stops++;
          setImmediate(() => recorder.emit('close', 0));
        };
        return recorder;
      },
    });

    await recording.started;
    await writeFile(join(directory, 'stop.request'), '');
    await recording.done;

    assert.equal(stops, 1);
    assert.equal(await readFile(join(directory, 'recording.webm'), 'utf8'), 'webm');
    assert.equal(JSON.parse(await readFile(join(directory, 'recording.json'), 'utf8')).state, 'complete');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('recorder startup failure is recorded without rejecting the caller', async () => {
  const directory = await temporaryDirectory();
  try {
    const recording = startRecording({
      directory,
      createRecorder: () => { throw new Error('Minecraft client unavailable'); },
    });

    await recording.started;
    await recording.done;
    const status = JSON.parse(await readFile(join(directory, 'recording.json'), 'utf8'));
    assert.equal(status.state, 'failed');
    assert.match(status.error, /Minecraft client unavailable/);
    assert.equal((await readdir(directory)).includes('recording.webm'), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('encoder failure retains recoverable partial video and is nonfatal', async () => {
  const directory = await temporaryDirectory();
  let recorder;
  try {
    const recording = startRecording({
      directory,
      createRecorder: async ({ output }) => {
        await writeFile(output, 'partial');
        recorder = new EventEmitter();
        recorder.stopCapture = () => {};
        return recorder;
      },
    });

    await recording.started;
    recorder.emit('close', 1);
    await recording.done;

    const status = JSON.parse(await readFile(join(directory, 'recording.json'), 'utf8'));
    assert.equal(status.state, 'failed');
    assert.match(status.error, /exited before the bot run ended/);
    assert.equal((await readdir(directory)).includes('recording.webm'), false);
    assert.equal(await readFile(join(directory, 'recording.part.webm'), 'utf8'), 'partial');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an early camera failure retains the camera diagnostic in its receipt', async () => {
  const directory = await temporaryDirectory();
  const recorder = new EventEmitter();
  recorder.stderr = new EventEmitter();
  recorder.stopCapture = () => {};
  try {
    const recording = startRecording({ directory, createRecorder: async () => recorder });
    await recording.started;
    recorder.stderr.emit('data', 'Native spectator did not attach before startup timeout');
    recorder.emit('close', 1);
    const status = await recording.done;
    assert.equal(status.state, 'failed');
    assert.match(status.error, /Native spectator did not attach before startup timeout/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('publishes playable footage if the camera exits before the run stops', async () => {
  const directory = await temporaryDirectory();
  const recorder = new EventEmitter();
  recorder.stopCapture = () => assert.fail('The camera already stopped');
  try {
    const recording = startRecording({
      directory,
      createRecorder: async ({ output }) => {
        await writeFile(output, 'webm');
        return recorder;
      },
    });
    await recording.started;
    recorder.emit('close', 0);
    const status = await recording.done;
    assert.equal(status.state, 'complete');
    assert.equal(status.interrupted, true);
    assert.equal(await readFile(join(directory, 'recording.webm'), 'utf8'), 'webm');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
