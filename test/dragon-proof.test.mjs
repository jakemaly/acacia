import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';
import { dragonEvidenceFile, readDragonFight, recoverSavedFightProof, savedFightProof } from '../src/dragon-proof.mjs';

const runId = '64cfe5ae9cb7';
const seed = '-1';
const before = { seed, tick: '20', killed: false, previous: false };
const after = { seed, tick: '520', killed: true, previous: true, exit: [0, 62, 0] };
const player = { dimension: 'minecraft:the_end', mode: 'survival', health: 16 };
const evidence = { runId, before, after, player };

test('saved fight evidence binds the live survivor, real exit location and timestamped world transition to the observed run', () => {
  assert.match(savedFightProof(runId, seed, evidence, after), /world tick 520/);
  assert.equal(savedFightProof(runId, seed, evidence, { ...after, tick: '500' }), null);
  assert.equal(savedFightProof(runId, seed, evidence, { ...after, seed: '5' }), null);
  assert.equal(savedFightProof(runId, seed, evidence, { ...after, exit: [0, 63, 0] }), null);
  assert.equal(savedFightProof(runId, seed, evidence, before), null);
  assert.equal(savedFightProof(runId, seed, { ...evidence, before: after }, after), null);
  assert.equal(savedFightProof(runId, seed, { ...evidence, player: { ...player, health: 0 } }, after), null);
  assert.equal(savedFightProof(runId, seed, { ...evidence, player: { ...player, dimension: 'minecraft:overworld' } }, after), null);
  assert.equal(savedFightProof(runId, seed, { ...evidence, runId: '42' }, after), null);
});

test('recovery corroborates archived evidence against the current gzip-NBT world save', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'acacia-dragon-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const world = join(directory, 'server', 'world');
  await mkdir(world, { recursive: true });
  const level = (killed, portal, version = 4189) => gzipSync(nbt.writeUncompressed(nbt.comp({ Data: nbt.comp({
    DataVersion: nbt.int(version), Time: nbt.long([0, 600]), WorldGenSettings: nbt.comp({ seed: nbt.long([-1, -1]) }),
    DragonFight: nbt.comp({ DragonKilled: nbt.byte(killed), PreviouslyKilled: nbt.byte(killed),
      ...(portal && { ExitPortalLocation: nbt.intArray(portal) }) }),
  }) }, '')));
  await writeFile(join(directory, dragonEvidenceFile), JSON.stringify(evidence));
  const manifest = { id: runId, seed };

  await writeFile(join(world, 'level.dat'), level(0, after.exit));
  assert.equal(await recoverSavedFightProof(directory, manifest), null);
  await writeFile(join(world, 'level.dat'), level(1, undefined));
  assert.equal(await recoverSavedFightProof(directory, manifest), null);
  await writeFile(join(world, 'level.dat'), level(1, after.exit, 4188));
  assert.equal(await recoverSavedFightProof(directory, manifest), null);
  await writeFile(join(world, 'level.dat'), level(1, after.exit));
  assert.deepEqual(await readDragonFight(directory), { ...after, tick: '600' });
  assert.match(await recoverSavedFightProof(directory, manifest), /Vanilla save confirmed/);
});
