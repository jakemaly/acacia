import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const nativeCamera = Object.freeze({
  attachmentFilename: 'camera.attached',
  width: 960,
  height: 540,
  framesPerSecond: 30,
});

const executable = fileURLToPath(new URL('../native-camera/native-camera.py', import.meta.url));

export function createNativeRecording({
  output,
  width = nativeCamera.width,
  height = nativeCamera.height,
  framesPerSecond = nativeCamera.framesPerSecond,
}, { launch = spawn } = {}) {
  const child = launch('python3', [
    executable, '--output', output, '--width', String(width), '--height', String(height),
    '--fps', String(framesPerSecond),
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stopCapture = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  return child;
}
