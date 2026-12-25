import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeCamera } from '../deploy/native-camera.mjs';

const serverInfo = /^\[\d{2}:\d{2}:\d{2}\] \[Server thread\/INFO\]: (.*)$/;

export function createRecordingCamera({ name, directory, write, report, signal }) {
  if (!/^Cam_[a-f0-9]{12}$/.test(name)) throw new Error('Invalid recording camera name.');
  const camera = `@a[name=${name},gamemode=spectator,limit=1]`;
  const player = '@a[name=Acacia,gamemode=survival,limit=1]';
  const marker = join(directory, nativeCamera.attachmentFilename);
  let joined = false;
  let target;
  let attachment;
  let published;

  function reconcile() {
    if (!joined || !target || signal.aborted) return;
    if (attachment?.target === target && (attachment.attached || Date.now() < attachment.retryAt)) return;
    const attempt = { target, requested: false, attached: false, retryAt: Date.now() + 5000 };
    attachment = attempt;
    write(`execute as ${camera} run spectate\nexecute at ${player} run tp ${camera} ~ ~ ~\n`);
    void delay(1500, undefined, { signal, ref: false }).then(() => {
      if (attachment !== attempt || signal.aborted) return;
      attempt.requested = true;
      write(`execute as ${camera} if entity ${player} run spectate Acacia @s\n`);
    }).catch(error => { if (!signal.aborted) report(error); });
  }

  return {
    onLine(line) {
      if (signal.aborted) return;
      const message = line.match(serverInfo)?.[1];
      if (message === `${name} joined the game` || message === `${name} left the game`) {
        joined = message === `${name} joined the game`;
        attachment = undefined;
        if (!joined && published) {
          void published.then(() => rm(marker, { force: true })).catch(report);
          published = undefined;
        }
        reconcile();
      } else if (message === 'Now spectating Acacia' && attachment?.requested && !attachment.attached) {
        attachment.attached = true;
        if (published) return;
        published = writeFile(marker, '', { flag: 'wx', mode: 0o600 }).catch(error => {
          if (error.code !== 'EEXIST') {
            published = undefined;
            attachment = undefined;
            report(error);
          }
        });
      }
    },
    observe(minecraft) {
      if (signal.aborted) return;
      const next = minecraft?.gamemode === 'survival' && minecraft.dimension
        ? `${minecraft.dimension}:${minecraft.lastDeath?.observedAt ?? ''}` : undefined;
      if (next !== target) attachment = undefined;
      target = next;
      reconcile();
    },
  };
}
