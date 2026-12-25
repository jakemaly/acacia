import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';
import { serverDeath, savedJavaDeath } from '../src/server-death.mjs';

const acacia = '9dcafea4-0481-3971-aa9c-3719fb534ea6';
const prefix = '[10:41:08] [Server thread/INFO]: ';
const drowning = `${prefix}Acacia drowned`;

test('Java death is an exact bot message from the vanilla server thread', () => {
  const noise = [
    `${prefix}<Acacia> Acacia drowned`,
    `${prefix}[Not Secure] <Viewer> Acacia drowned`,
    `${prefix}[Server] Acacia drowned`,
    `${prefix}Acacia lost connection: Timed out`,
    `${prefix}Acacia drowned [fake]`,
    `${prefix}AcaciaTwo drowned`,
    `${prefix}Villager drowned`,
    '[10:41:08] [Netty Server IO #0/INFO]: Acacia drowned',
  ].join('\n');
  assert.equal(serverDeath(noise), null);
  assert.deepEqual(serverDeath(`${drowning}\r\n${noise}`), { serverTime: '10:41:08', cause: 'Acacia drowned' });
  assert.equal(serverDeath(`${drowning}\n${prefix}Acacia joined the game`), null);
  assert.deepEqual(serverDeath(`${prefix}Acacia was shot by Skeleton using [Bow]`), {
    serverTime: '10:41:08', cause: 'Acacia was shot by Skeleton using [Bow]',
  });
});

async function writePlayer(root, { health, deathTime, mode = 0, place = true }) {
  const player = join(root, 'server', 'world', 'playerdata');
  await mkdir(player, { recursive: true });
  const data = nbt.comp({
    DataVersion: nbt.int(4189), Health: nbt.float(health), DeathTime: nbt.short(deathTime), playerGameType: nbt.int(mode),
    ...(place && { LastDeathLocation: nbt.comp({ dimension: nbt.string('minecraft:overworld'), pos: nbt.intArray([287, 40, -507]) }) }),
  }, '');
  await writeFile(join(player, `${acacia}.dat`), gzipSync(nbt.writeUncompressed(data)));
}

test('the saved Hardcore death screen corroborates the flooded-cave incident', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-death-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePlayer(root, { health: 0, deathTime: 353 });
  await writeFile(join(root, 'server.log'), `${drowning}\n[10:41:26] [Server thread/INFO]: Acacia lost connection: Timed out\n`);
  assert.deepEqual(await savedJavaDeath(root, 'Acacia', '2026-12-06T10:41:27.162Z'), {
    observedAt: '2026-12-06T10:41:08.000Z', cause: 'Acacia drowned', source: 'java-save',
    dimension: 'overworld', x: 287, y: 40, z: -507,
  });
});

test('a prior death entry and location cannot classify a living reconnect as dead', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-alive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePlayer(root, { health: 20, deathTime: 0 });
  await writeFile(join(root, 'server.log'), drowning);
  assert.equal(await savedJavaDeath(root, 'Acacia', '2026-12-06T10:41:27.162Z'), null);
});

test('a saved death screen still proves death if the console message is missing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-death-missing-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePlayer(root, { health: 0, deathTime: 200 });
  const death = await savedJavaDeath(root, 'Acacia', '2026-12-06T10:41:27.162Z');
  assert.equal(death?.source, 'java-save');
  assert.match(death.cause, /Hardcore death screen/);
});

test('a confirmed Hardcore spectator death can cross UTC midnight', async t => {
  const root = await mkdtemp(join(tmpdir(), 'acacia-midnight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writePlayer(root, { health: 20, deathTime: 0, mode: 3 });
  await writeFile(join(root, 'server.log'), '[23:59:56] [Server thread/INFO]: Acacia was slain by Zombie\n');
  const death = await savedJavaDeath(root, 'Acacia', '2026-12-06T00:00:16.000Z');
  assert.equal(death?.observedAt, '2026-12-05T23:59:56.000Z');
});
