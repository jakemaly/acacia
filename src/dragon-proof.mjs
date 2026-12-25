import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { offlinePlayerId, readWorldTag, worldDataVersion } from './world-save.mjs';

export const dragonEvidenceFile = 'dragon-fight.json';

function long(pair) {
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isInteger)) return;
  return (BigInt(pair[0]) << 32n) | BigInt.asUintN(32, BigInt(pair[1]));
}

export async function readDragonFight(directory) {
  const data = (await readWorldTag(directory, 'level.dat'))?.Data;
  const fight = data?.DragonFight;
  const seed = long(data?.WorldGenSettings?.seed);
  const tick = long(data?.Time);
  if (data?.DataVersion !== worldDataVersion || seed === undefined || tick === undefined ||
      ![0, 1].includes(fight?.DragonKilled) || ![0, 1].includes(fight?.PreviouslyKilled)) return null;
  const exit = fight.ExitPortalLocation;
  return { seed: String(seed), tick: String(tick), killed: fight.DragonKilled === 1, previous: fight.PreviouslyKilled === 1,
    ...(Array.isArray(exit) && exit.length === 3 && exit.every(Number.isInteger) && { exit }) };
}

export async function readSavedPlayer(directory, name) {
  const player = await readWorldTag(directory, 'playerdata', `${offlinePlayerId(name)}.dat`);
  if (player?.DataVersion !== worldDataVersion || typeof player.Dimension !== 'string' || player.playerGameType !== 0 ||
      !Number.isFinite(player.Health)) return null;
  return { dimension: player.Dimension, mode: 'survival', health: player.Health };
}

export async function readSavedEndPlayer(directory, name) {
  const player = await readSavedPlayer(directory, name);
  return player?.dimension === 'minecraft:the_end' ? player : null;
}

export function savedFightProof(id, seed, evidence, latest) {
  const { runId, before, after, player } = evidence ?? {};
  if (runId !== id || before?.seed !== seed || after?.seed !== seed || latest?.seed !== seed ||
      before.killed !== false || before.previous !== false || after.killed !== true || after.previous !== true ||
      latest.killed !== true || latest.previous !== true || !Array.isArray(after.exit) || after.exit.length !== 3 ||
      !after.exit.every(Number.isInteger) || !after.exit.every((value, index) => value === latest.exit?.[index]) ||
      player?.dimension !== 'minecraft:the_end' || player?.mode !== 'survival' || !Number.isFinite(player?.health) ||
      player.health <= 0 || player.health > 20 || ![before.tick, after.tick, latest.tick].every(value => /^\d+$/.test(value)) ||
      BigInt(before.tick) >= BigInt(after.tick) || BigInt(after.tick) > BigInt(latest.tick)) return null;
  return `Vanilla save confirmed the dragon kill in ${id} at world tick ${after.tick}, with Acacia alive in the End and the exit portal recorded.`;
}

export async function recoverSavedFightProof(directory, manifest) {
  if (!manifest?.id || typeof manifest.seed !== 'string') return null;
  try {
    const evidence = JSON.parse(await readFile(join(directory, dragonEvidenceFile), 'utf8'));
    if (!evidence.after) return null;
    return savedFightProof(manifest.id, manifest.seed, evidence, await readDragonFight(directory));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}
