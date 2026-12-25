import { setTimeout as delay } from 'node:timers/promises';

const stageStatus = (selection, epoch) => ({ id: selection.stage, label: selection.label, state: 'playing', epoch,
  ...(selection.handoff?.focus && { focus: selection.handoff.focus }) });
const sameJob = (a, b) => a.stage === b.stage && a.handoff?.focus === b.handoff?.focus;

export async function runHardcoreEpisodes({ signal, sample, play, record, intervalMs = 2000 }) {
  let selection;
  while (!selection) {
    signal.throwIfAborted();
    selection = await sample(signal);
    if (!selection) await delay(intervalMs, undefined, { signal });
  }

  for (let epoch = 1; ; epoch++) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const episodeSignal = AbortSignal.any([signal, controller.signal]);
    const stage = stageStatus(selection, epoch);
    let current = selection;
    let sealed = false;
    let admitted = 0;
    const episode = {
      signal: episodeSignal, selection, stage,
      current: () => current,
      admit() {
        if (sealed || episodeSignal.aborted) return false;
        admitted++;
        return true;
      },
      release() { admitted--; },
    };
    await record('stage_entered', { stage, observedAt: selection.observedAt, handoff: selection.handoff });
    episodeSignal.throwIfAborted();
    const playing = Promise.resolve().then(() => play(episode));
    const watching = watch();
    let outcome;
    try {
      outcome = await Promise.race([playing.then(value => ({ value })), watching.then(next => ({ next }))]);
    } finally {
      sealed = true;
      controller.abort();
      await Promise.allSettled([playing, watching]);
    }
    signal.throwIfAborted();

    const confirmed = await sample(signal);
    signal.throwIfAborted();
    const next = outcome.next ?? (confirmed && !sameJob(confirmed, selection) ? confirmed : undefined);
    if (confirmed?.canRotate && next && sameJob(confirmed, next)) {
      await record(confirmed.stage === stage.id ? 'focus_verified' : 'stage_verified', { stage, next: stageStatus(confirmed, epoch + 1),
        observedAt: confirmed.observedAt, handoff: confirmed.handoff });
      selection = confirmed;
    } else if (outcome.next) {
      await record('stage_handoff_deferred', { stage, observedAt: confirmed?.observedAt });
      selection = confirmed?.stage === selection.stage ? confirmed : current;
    } else return outcome.value;

    async function watch() {
      try {
        while (!episodeSignal.aborted) {
          await delay(intervalMs, undefined, { signal: episodeSignal });
          const candidate = await sample(episodeSignal);
          episodeSignal.throwIfAborted();
          if (!candidate) continue;
          if (sameJob(candidate, selection)) {
            current = candidate;
            continue;
          }
          if (candidate.stage === stage.id) current = candidate;
          if (candidate.canRotate && admitted === 0) {
            sealed = true;
            return candidate;
          }
        }
      } catch (error) {
        if (!episodeSignal.aborted) throw error;
      }
      return null;
    }
  }
}
