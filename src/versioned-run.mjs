import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectedRelease } from './release.mjs';
import { createDependencyInstaller } from './modal-setup.mjs';

export const newRunId = () => randomUUID().replaceAll('-', '').slice(0, 12);
export const loadRunModule = path => import(pathToFileURL(path).href);

export function deferRun(pending, prepare) {
  let actual, cancelled = false;
  const run = new Proxy(pending, {
    get(target, key) { return actual && key !== 'done' && key !== 'stop' ? actual[key] : target[key]; },
    set(target, key, value) {
      if (actual && key !== 'done' && key !== 'stop') actual[key] = value;
      else target[key] = value;
      return true;
    },
  });
  pending.stop = async reason => {
    cancelled = true;
    if (actual) await actual.stop(reason);
    else {
      pending.state = 'stopped';
      pending.detail = reason?.message ?? 'Stopped by operator.';
    }
  };
  pending.done = (async () => {
    try {
      const launch = await prepare(() => cancelled);
      if (cancelled) return;
      actual = launch();
      await actual.done;
    } catch (error) {
      if (!cancelled || actual) throw error;
    }
  })();
  return run;
}

export function createLocalRunLauncher({ repo, root, start, load = loadRunModule,
  select = () => selectedRelease({ root, repo }), install = createDependencyInstaller({ output: join(root, 'modal-releases', 'dependencies') }) }) {
  return config => {
    const id = config.id ?? newRunId();
    return deferRun({ id, hardcore: Boolean(config.hardcore), parent: config.parent, state: 'starting', activity: [],
      collectionSession: config.collection?.id }, async stopped => {
      const release = config.collection?.runtime ? config.collection.release : await select();
      if (stopped()) return;
      if (config.liveTrial && (!release || release.commit !== config.liveTrial.release)) {
        throw new Error('Live trial release does not match the selected build.');
      }
      if (!release) return () => start({ ...config, id });
      await install(release);
      if (stopped()) return;
      const module = await load(join(release.path, 'src/run.mjs'));
      if (config.liveTrial && !module.livePolicies?.includes(config.liveTrial.policy)) {
        throw new Error('The selected build does not implement this live policy.');
      }
      return () => {
        if (config.collection) config.collection.release = release;
        return module.startRun({ ...config, id, pinnedRelease: release });
      };
    });
  };
}
