import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export async function readBotDatabase(path, read) {
  let scratch;
  try {
    if (path.endsWith('.gz')) {
      scratch = await mkdtemp(join(tmpdir(), 'acacia-db-'));
      const file = join(scratch, 'bot-data.sqlite');
      await pipeline(createReadStream(path), createGunzip(), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      const wal = /[.]sqlite[.]([a-f0-9]{64})[.]gz$/.exec(path);
      if (wal) {
        const source = path.slice(0, wal.index) + '.sqlite-wal';
        if (!(await lstat(source)).isFile()) throw new Error('Invalid WAL file');
        const hash = createHash('sha256');
        const input = createReadStream(source);
        input.on('data', chunk => hash.update(chunk));
        await pipeline(input, createWriteStream(file + '-wal', { flags: 'wx', mode: 0o600 }));
        if (hash.digest('hex') !== wal[1]) throw new Error('WAL digest mismatch');
      }
      path = file;
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try { return await read(db); } finally { db.close(); }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
