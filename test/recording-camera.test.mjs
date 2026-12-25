import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRecordingCamera } from '../src/recording-camera.mjs';

const name = 'Cam_abcdef123456';
const info = message => `[12:00:00] [Server thread/INFO]: ${message}`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-camera-test-'));
  const controller = new AbortController();
  const commands = [];
  const errors = [];
  t.after(async () => { controller.abort(); await rm(directory, { recursive: true, force: true }); });
  const camera = createRecordingCamera({ name, directory, signal: controller.signal,
    write: command => commands.push(command), report: error => errors.push(error) });
  const readMarker = () => readFile(join(directory, 'camera.attached'));
  return { camera, commands, errors, controller, readMarker };
}

async function eventually(condition) {
  for (let i = 0; i < 80; i++) {
    if (await condition()) return;
    await delay(25);
  }
  assert.fail('The camera condition did not become true.');
}

test('native camera waits for its own join and an acknowledged spectate before publishing readiness', async t => {
  const { camera, commands, readMarker, errors } = await fixture(t);
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  camera.onLine(info('AnotherPlayer joined the game'));
  camera.onLine(info('Now spectating Acacia'));
  assert.deepEqual(commands, []);
  await assert.rejects(readMarker(), { code: 'ENOENT' });

  camera.onLine(info(`${name} joined the game`));
  assert.equal(commands.length, 1);
  assert.match(commands[0], /as @a\[name=Cam_abcdef123456,gamemode=spectator,limit=1\] run spectate/);
  assert.match(commands[0], /run tp @a\[name=Cam_abcdef123456,gamemode=spectator,limit=1\]/);
  assert.doesNotMatch(commands[0], /\b(?:tp|spectate|gamemode|kill) Acacia\b/);
  camera.onLine(info('Now spectating Acacia'));
  await assert.rejects(readMarker(), { code: 'ENOENT' });
  await eventually(() => commands.length === 2);
  assert.match(commands[1], /spectate Acacia @s/);
  await assert.rejects(readMarker(), { code: 'ENOENT' });
  camera.onLine(info('Now spectating Acacia'));
  await eventually(() => readMarker().then(() => true, () => false));
  assert.deepEqual(errors, []);
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  assert.equal(commands.length, 2, 'a verified camera is not restarted during ordinary status updates');
});

test('native camera retains readiness across dimensions and removes it on logout', async t => {
  const { camera, commands, controller, readMarker } = await fixture(t);
  camera.onLine(info(`${name} joined the game`));
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  await eventually(() => commands.length === 2);
  camera.onLine(info('Now spectating Acacia'));
  await eventually(() => readMarker().then(() => true, () => false));
  camera.observe({ dimension: 'the_nether', gamemode: 'survival' });
  assert.equal(commands.length, 3);
  await readMarker();
  await eventually(() => commands.length === 4);
  assert.match(commands[3], /spectate Acacia @s/);
  camera.onLine(info('Now spectating Acacia'));
  await readMarker();
  camera.onLine(info(`${name} left the game`));
  await eventually(() => readMarker().then(() => false, error => error.code === 'ENOENT'));
  camera.observe({ dimension: 'the_nether', gamemode: 'survival' });
  assert.equal(commands.length, 4, 'a disconnected spectator must not be controlled');
  controller.abort();
  camera.onLine(info(`${name} joined the game`));
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  await delay(50);
  assert.equal(commands.length, 4);
});

test('native camera retries an unacknowledged attachment and ignores delayed obsolete requests', async t => {
  const { camera, commands } = await fixture(t);
  const clock = t.mock.method(Date, 'now', () => 1000);
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  camera.onLine(info(`${name} joined the game`));
  assert.equal(commands.length, 1);
  clock.mock.mockImplementation(() => 7000);
  camera.observe({ dimension: 'overworld', gamemode: 'survival' });
  assert.equal(commands.length, 2, 'a failed attach is retried after the backoff');
  await eventually(() => commands.length === 3);
  assert.match(commands[2], /spectate Acacia @s/);
  await delay(100);
  assert.equal(commands.length, 3, 'the superseded attempt must not send another spectate');
});

test('native camera rejects names that could target another player', () => {
  for (const invalid of ['Acacia', 'Cam_abcdef123456,limit=2', 'Cam_GHIJKL123456']) {
    assert.throws(() => createRecordingCamera({ name: invalid, directory: '/tmp', write() {}, report() {},
      signal: new AbortController().signal }), /Invalid recording camera name/);
  }
});
