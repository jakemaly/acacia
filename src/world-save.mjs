import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import nbt from 'prismarine-nbt';

const unzip = promisify(gunzip);
const limit = 4 * 1024 * 1024;

export const worldDataVersion = 4189;

export function offlinePlayerId(username) {
  const id = createHash('md5').update(`OfflinePlayer:${username}`).digest();
  id[6] = (id[6] & 0x0f) | 0x30;
  id[8] = (id[8] & 0x3f) | 0x80;
  return id.toString('hex').replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-');
}

export async function readWorldTag(directory, ...path) {
  const handle = await open(join(directory, 'server', 'world', ...path), 'r');
  try {
    const { size } = await handle.stat();
    if (!size || size > limit) return null;
    const compressed = await handle.readFile();
    return nbt.simplify(nbt.parseUncompressed(await unzip(compressed, { maxOutputLength: limit })));
  } finally { await handle.close(); }
}
