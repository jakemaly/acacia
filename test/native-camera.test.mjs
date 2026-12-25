import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeRecording, nativeCamera } from '../deploy/native-camera.mjs';

test('native camera starts its supervisor with the recording defaults and stops it gracefully', async () => {
  const launches = [];
  const signals = [];
  const child = { exitCode: null, signalCode: null, kill: signal => signals.push(signal) };
  const recorder = createNativeRecording({ output: '/recording/recording.part.webm' }, {
    launch: (...args) => { launches.push(args); return child; },
  });
  assert.equal(recorder, child);
  assert.equal(nativeCamera.attachmentFilename, 'camera.attached');
  assert.deepEqual([nativeCamera.width, nativeCamera.height, nativeCamera.framesPerSecond], [854, 480, 18]);
  const [program, args, options] = launches[0];
  assert.equal(program, 'python3');
  assert.match(args[0], /\/native-camera\/native-camera\.py$/);
  assert.deepEqual(args.slice(1), ['--output', '/recording/recording.part.webm', '--width', '854',
    '--height', '480', '--fps', '18']);
  assert.deepEqual(options.stdio, ['ignore', 'ignore', 'pipe']);
  await recorder.stopCapture();
  assert.deepEqual(signals, ['SIGTERM']);
  child.signalCode = 'SIGTERM';
  await recorder.stopCapture();
  assert.deepEqual(signals, ['SIGTERM'], 'an already exited supervisor must not be signaled again');
});

test('native camera forwards explicit output settings to its supervisor', () => {
  let command;
  const child = { exitCode: null, signalCode: null, kill() {} };
  createNativeRecording({ output: '/capture/clip.webm', width: 640, height: 360, framesPerSecond: 12 }, {
    launch: (...args) => { command = args; return child; },
  });
  assert.deepEqual(command[1].slice(1), ['--output', '/capture/clip.webm', '--width', '640', '--height', '360', '--fps', '12']);
});
