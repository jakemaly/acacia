import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runHardcoreEpisodes } from '../src/hardcore-episodes.mjs';

const start = { stage: 'stronghold', label: 'Reach the End', canRotate: true };
const end = { stage: 'dragon_bed', label: 'Kill the dragon', canRotate: true };

test('an admitted call and its unread result must settle before a fresh episode', async () => {
  const controller = new AbortController();
  const opened = Promise.withResolvers();
  const switched = Promise.withResolvers();
  const stages = [];
  let current = start;
  let exiting = false;
  const done = runHardcoreEpisodes({
    signal: controller.signal, sample: async () => current, intervalMs: 2, record() {},
    async play(episode) {
      stages.push(episode.selection.stage);
      if (episode.selection.stage === end.stage) {
        assert.equal(exiting, true);
        switched.resolve();
        return 'finished';
      }
      assert.equal(episode.admit(), true);
      opened.resolve(episode);
      await new Promise(resolve => episode.signal.addEventListener('abort', resolve, { once: true }));
      assert.equal(episode.admit(), false);
      exiting = true;
    },
  });
  const first = await opened.promise;
  current = end;
  await delay(15);
  assert.deepEqual(stages, [start.stage]);
  current = { ...end, canRotate: false };
  first.release();
  await delay(15);
  assert.deepEqual(stages, [start.stage]);
  current = end;
  await switched.promise;
  assert.equal(await done, 'finished');
  assert.deepEqual(stages, [start.stage, end.stage]);
});

test('a terminal world signal during session teardown prevents a successor', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const stages = [];
  let current = start;
  const done = runHardcoreEpisodes({
    signal: controller.signal, sample: async () => current, intervalMs: 2, record() {},
    async play(episode) {
      stages.push(episode.selection.stage);
      started.resolve();
      await new Promise(resolve => episode.signal.addEventListener('abort', resolve, { once: true }));
      controller.abort(new Error('verified win'));
    },
  });
  await started.promise;
  current = end;
  await assert.rejects(done, /verified win/);
  assert.deepEqual(stages, [start.stage]);
});

test('an episode ending as its gate settles still advances from verified evidence', async () => {
  const stages = [];
  let current = start;
  const result = await runHardcoreEpisodes({
    signal: new AbortController().signal, sample: async () => current, record() {},
    async play(episode) {
      stages.push(episode.selection.stage);
      if (episode.selection.stage === start.stage) current = end;
      return 'finished';
    },
  });
  assert.equal(result, 'finished');
  assert.deepEqual(stages, [start.stage, end.stage]);
});

test('a confirmed resource milestone gives the next job a clean context within the same stage', async () => {
  let current = { ...start, stage: 'end_kit', handoff: { focus: 'collect_pearls', pearls: 14 } };
  const seen = [], events = [];
  await runHardcoreEpisodes({
    signal: new AbortController().signal, sample: async () => current,
    record(type) { events.push(type); },
    async play(episode) {
      seen.push(episode.stage.focus);
      current = { ...current, handoff: { focus: 'craft_eyes', pearls: 15 } };
    },
  });
  assert.deepEqual(seen, ['collect_pearls', 'craft_eyes']);
  assert.deepEqual(events, ['stage_entered', 'focus_verified', 'stage_entered']);
});
