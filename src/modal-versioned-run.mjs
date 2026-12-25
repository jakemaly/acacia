import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { deferRun, loadRunModule, newRunId } from './versioned-run.mjs';

export function startVersionedModalRun(config, { releaseManager, control, load = loadRunModule }) {
  const id = config.id ?? newRunId();
  const runKey = config.runKey ?? randomUUID().replaceAll('-', '');
  const pending = { id, runKey, hardcore: Boolean(config.hardcore), parent: config.parent, state: 'starting', activity: [] };
  pending.proxyViewer = (_req, res) => res.writeHead(503).end();
  pending.proxyViewerUpgrade = (_req, socket) => socket.destroy();
  return deferRun(pending, async stopped => {
    const release = config.release ?? await releaseManager.prepare();
    if (stopped()) return;
    const module = await load(join(release.path, 'src/modal-run.mjs'));
    return () => module.startModalRun({ ...config, id, runKey, release }, { releaseManager, control });
  });
}
