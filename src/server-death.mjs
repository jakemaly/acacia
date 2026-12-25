import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { offlinePlayerId, readWorldTag, worldDataVersion } from './world-save.mjs';

const serverLine = /^\[((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)\] \[Server thread\/INFO\]: (.+)$/;
const logTailBytes = 128 * 1024;
const dayMs = 24 * 60 * 60 * 1000;

const deathMessage = new RegExp(`^(?:${[
  'drowned(?: while trying to escape .+)?',
  'died(?: because of .+| from dehydration(?: while trying to escape .+)?)?',
  'was (?:shot|slain|fireballed|blown up|smashed|pummeled|impaled|stung|frozen to death) by .+',
  'was shot by a skull from .+',
  'was killed(?: by .+| while (?:fighting|trying to hurt) .+)?',
  'was squashed by .+', 'was squished too much',
  'was skewered by a falling stalactite(?: while fighting .+)?',
  'was impaled on a stalagmite(?: while fighting .+)?',
  'was roasted in dragon\'s breath(?: by .+)?',
  'was obliterated by a sonically-charged shriek(?: while trying to escape .+)?',
  'was burned to a crisp while fighting .+', 'burned to death',
  'was doomed to fall(?: by .+)?', 'fell too far and was finished by .+',
  'fell (?:from a high place|out of the world|while climbing|off (?:a ladder|scaffolding|some (?:twisting vines|weeping vines|vines)))',
  'hit the ground too hard(?: while trying to escape .+)?',
  'suffocated in a wall(?: while fighting .+)?', 'went up in flames',
  'tried to swim in lava(?: to escape .+)?', 'discovered the floor was lava',
  'went off with a bang(?: while fighting .+| due to a firework fired from .+)?',
  'was struck by lightning(?: while fighting .+)?', 'was pricked to death',
  'walked (?:into (?:fire while fighting|a cactus while trying to escape)|into the danger zone due to) .+',
  'was poked to death by a sweet berry bush(?: while trying to escape .+)?',
  'experienced kinetic energy(?: while trying to escape .+)?',
  'left the confines of this world(?: while fighting .+)?', "didn't want to live in the same world as .+",
  'withered away(?: while fighting .+)?', 'starved to death(?: while fighting .+)?',
  'was stung to death', 'froze to death', 'blew up',
].join('|')})$`);

export function serverDeath(log, username = 'Acacia') {
  let death = null;
  for (const line of log.split(/\r?\n/)) {
    const match = serverLine.exec(line);
    if (!match) continue;
    const [, serverTime, cause] = match;
    if (cause === `${username} joined the game`) death = null;
    if (cause.startsWith(`${username} `) && deathMessage.test(cause.slice(username.length + 1))) {
      death = { serverTime, cause };
    }
  }
  return death;
}

async function readTail(path) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, logTailBytes));
    const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
    return tail.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

async function existing(operation) {
  try { return await operation(); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function observedTime(serverTime, referenceMs) {
  const observed = new Date(referenceMs);
  observed.setUTCHours(...serverTime.split(':').map(Number), 0);
  if (+observed - referenceMs > dayMs / 2) observed.setTime(+observed - dayMs);
  if (referenceMs - +observed > dayMs / 2) observed.setTime(+observed + dayMs);
  return observed.toISOString();
}

export async function savedJavaDeath(directory, username = 'Acacia', failureAt) {
  const playerFile = `${offlinePlayerId(username)}.dat`;
  const player = await existing(() => readWorldTag(directory, 'playerdata', playerFile));
  const location = player?.LastDeathLocation;
  const deathScreen = player?.Health === 0 && player.DeathTime > 0;
  if (player?.DataVersion !== worldDataVersion || !(deathScreen || (player.playerGameType === 3 && location))) return null;

  const wrapperLog = await existing(() => readTail(join(directory, 'server.log')));
  const death = serverDeath(wrapperLog ?? '', username) ??
    serverDeath(await existing(() => readTail(join(directory, 'server', 'logs', 'latest.log'))) ?? '', username);
  if (!death && !deathScreen) return null;

  const failureMs = Date.parse(failureAt);
  const referenceMs = Number.isFinite(failureMs) ? failureMs :
    (await stat(join(directory, 'server', 'world', 'playerdata', playerFile))).mtimeMs;
  const point = location?.pos;
  const dimension = location?.dimension;
  return {
    observedAt: death ? observedTime(death.serverTime, referenceMs) : new Date(referenceMs).toISOString(),
    cause: death?.cause ?? `Minecraft saved ${username} on the Hardcore death screen.`, source: 'java-save',
    ...(Array.isArray(point) && point.length === 3 && point.every(Number.isInteger) && typeof dimension === 'string' &&
      { dimension: dimension.replace(/^minecraft:/, ''), x: point[0], y: point[1], z: point[2] }),
  };
}

async function gameData(directory, read) {
  const data = join(directory, 'bot');
  const paths = await readdir(data, { recursive: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const file = paths.find(path => path.endsWith('/bot-data.sqlite'));
  if (!file) return null;
  const db = new DatabaseSync(join(data, file), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
export function recordedDeath(directory) {
  return gameData(directory, db => db.prepare(
    'SELECT dimension, x, y, z, observed_at AS observedAt, cause FROM bot_last_death LIMIT 1',
  ).get() ?? null);
}
