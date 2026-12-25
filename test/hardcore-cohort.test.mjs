import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { hardcoreCohort } from '../scripts/hardcore-cohort.mjs';

const at = seconds => new Date(Date.UTC(2026, 11, 15, 12) + seconds * 1000).toISOString();
const diamond = { 'minecraft:story/mine_diamond': { done: true, criteria: { diamond: '2026-12-15 12:02:00 +0000' } } };
const view = (time, tick = 11000, food = 20) => ['view_status', time, {}, { result: { situation: {
  botId: 'Acacia', gameMode: 'survival', dimension: 'overworld', position: { y: 68 }, observedAt: at(time),
  clock: { timeOfDay: tick }, vitals: { health: 20, food }, hardcoreReadiness: { autoEdibleFood: 0 },
  inventory: { stacks: [{ name: 'coal', count: 3 }, { name: 'coal', count: 4 }] },
  nearby: { mobs: [{ name: 'pig', age: 'adult', count: 7, nearest: { distance: 21.3 } }] },
} } }];
const hunt = (time, actionId = 'hunt') => ['run_objective', time, { rationale: 'private',
  objective: { kind: 'prepare', hunt: { mob_name: 'pig', drop_name: 'porkchop', count: 24 } } },
{ execution: { state: 'accepted', actionId } }];
const poll = (time, gained, requestId = 2, actionId = 'hunt') => ['wait_for_action', time, { action_id: 'hunt' },
  { execution: { state: 'pending', actionId, progress: { progress: { sampledAt: at(time), distanceTravelledBlocks: time * 2 },
    request: { requestId, evidence: { checkpoint: { childAction: 'collect_mob_drop', childCheckpoint: { gained } } } } } } }];

async function archive(t) {
  const root = await mkdtemp(join(tmpdir(), 'acacia-cohort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function life(id, rows, { earned = {}, state = 'dead', age = 1 } = {}) {
    const dir = join(root, id), player = join(dir, 'server/world/advancements'), dbDir = join(dir, 'bot/world/bots/Acacia');
    await mkdir(player, { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await writeFile(join(dir, 'run.json'), JSON.stringify({ id, bot: 'Acacia', hardcore: true, sourceCommit: 'a'.repeat(40) }));
    await writeFile(join(dir, 'result.json'), JSON.stringify({ state, death: state === 'dead' ?
      { observedAt: at(300), dimension: 'overworld', y: 60 } : undefined }));
    await writeFile(join(player, 'spectator.json'), JSON.stringify(diamond));
    if (earned) await writeFile(join(player, '9dcafea4-0481-3971-aa9c-3719fb534ea6.json'), JSON.stringify(earned));
    const db = new DatabaseSync(join(dir, 'scratch.db'));
    db.exec(`
      CREATE TABLE bot_status (bot_id, updated_at, time_of_day);
      CREATE TABLE action_requests (request_id, bot_id, requested_at, action_name, request_json);
      CREATE TABLE action_responses (request_id, response_json);
    `);
    db.prepare('INSERT INTO bot_status VALUES (?, ?, ?)').run('Acacia', at(300 + age), 16500);
    for (const [index, [name, time, args, reply, bot = 'Acacia']] of rows.entries()) {
      db.prepare('INSERT INTO action_requests VALUES (?, ?, ?, ?, ?)').run(index + 1, bot, at(time), name, JSON.stringify(args));
      if (reply) db.prepare('INSERT INTO action_responses VALUES (?, ?)').run(index + 1, JSON.stringify(reply));
    }
    db.close();
    await writeFile(join(dbDir, 'bot-data.sqlite.gz'), gzipSync(await readFile(join(dir, 'scratch.db'))));
  }
  return { life, root };
}

test('matches pending food gains to the admitted action and request and counts each life once', async t => {
  const { life, root } = await archive(t);
  await life('a'.repeat(12), [view(0), hunt(8), poll(10, 4, 1), poll(11, 8, 2, 'other'), poll(32, 3),
    poll(277, 13), view(280, 11999), hunt(281, 'retry')]);
  await life('b'.repeat(12), [view(0), ['navigate', 2, {}], hunt(3)], { state: 'won', earned: diamond });
  const report = await hardcoreCohort(root);
  assert.deepEqual(report.all, { bulk: { lives: 1, diamonds: 0 }, other: { lives: 1, diamonds: 1 } });
  assert.equal(report.work.hunts, 2);
  assert.equal(report.work.missingGainSamples, 1);
  assert.deepEqual(report.firstThree, { beforeNominalNight: 1, stillPendingAtNight: 1, after: 0, unobserved: 1 });
  const [first, retry] = report.cases;
  assert.equal(first.inventory.coal, 7);
  assert.equal(first.distance, 21.3);
  assert.equal(first.firstDropMs, 32000);
  assert.deepEqual(first.firstThree, { poll: 5, ms: 32000, gained: 3, blocks: 64 });
  assert.equal(first.last.gained, 13);
  assert.equal(first.continuedMs, 245000);
  assert.equal(retry.continuedMs, null);
  assert.equal(report.preDiamondDeaths.highNight, 1);
  assert.equal(JSON.stringify(report).includes('private'), false);
});

test('a newer night view, stale observations, low hunger and the Java diamond timestamp constrain eligibility', async t => {
  const { life, root } = await archive(t);
  await life('a'.repeat(12), [view(0, 12419), view(8, 12579), hunt(12), view(15), hunt(46), view(119), hunt(120),
    view(121), hunt(124)], { earned: diamond });
  await life('b'.repeat(12), [view(0, 9000, 17), hunt(5)], { age: 42 });
  await life('c'.repeat(12), [view(0), [...hunt(5), 'Spectator']]);
  const report = await hardcoreCohort(root);
  assert.equal(report.work.hunts, 0);
  assert.equal(report.work.decisions, 1);
  assert.equal(report.all.other.lives, 1);
  assert.equal(report.highHungerNoReserve.other.lives, 0);
  assert.equal(report.advancements.diamond, 1);
  assert.equal(report.preDiamondDeaths.missingClock, 1);
});

test('a mixed prepare request counts only matching food checkpoints and measures reserve at that decision', async t => {
  const { life, root } = await archive(t);
  const stocked = view(0);
  stocked[3].result.situation.hardcoreReadiness.autoEdibleFood = 4;
  const unrelated = poll(16, 8);
  unrelated[3].execution.progress.request.evidence.checkpoint.childAction = 'collect_block';
  const invalid = hunt(115);
  invalid[2].objective.hunt.drop_name = 'raw_porkchop';
  await life('a'.repeat(12), [stocked, hunt(8), unrelated, poll(22, 1), poll(46, 2), poll(94, 3), view(110), invalid]);
  const report = await hardcoreCohort(root);
  assert.equal(report.work.hunts, 1);
  assert.equal(report.all.bulk.lives, 1);
  assert.equal(report.highHungerNoReserve.other.lives, 1);
  assert.equal(report.cases[0].firstDropMs, 22_000);
  assert.equal(report.cases[0].firstTwoMs, 46_000);
  assert.equal(report.firstThree.after, 1);
});

test('incomplete saves are censored and absent player evidence cannot count as a control', async t => {
  const { life, root } = await archive(t);
  await life('a'.repeat(12), [view(0), hunt(3)], { state: 'stopped' });
  await life('b'.repeat(12), [view(0), hunt(3)], { earned: null });
  await life('c'.repeat(12), []);
  const report = await hardcoreCohort(root);
  assert.equal(report.work.excluded, 1);
  assert.equal(report.work.lives, 0);
  assert.deepEqual(report.errors, [{ id: 'b'.repeat(12), error: 'ENOENT' },
    { id: 'c'.repeat(12), error: 'no-survival-observations' }]);
});
