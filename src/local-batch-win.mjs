import { randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const receiptPath = root => join(root, 'local-batch-win.json');
export const verifiedWinner = run => run?.state === 'won' && !run.lab && /^[a-f0-9]{12}$/.test(run.id);

export async function readLocalBatchWin(root) {
  return readFile(receiptPath(root), 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

export async function recordLocalBatchWin(root, run, index) {
  if (!verifiedWinner(run)) throw new Error('A verified local dragon kill is required.');
  const receipt = { id: run.id, world: index + 1, detail: run.detail, recordedAt: new Date().toISOString() };
  const temporary = join(root, `.local-batch-win-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    await link(temporary, receiptPath(root));
    return receipt;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readLocalBatchWin(root);
  } finally {
    await rm(temporary, { force: true });
  }
}
