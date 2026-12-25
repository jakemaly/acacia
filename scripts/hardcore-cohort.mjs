import { globSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BEDTIME_START_TICK, isBedSleepTime } from '../mine-ai-mcp/src/world/daylight.ts';
import { readBotDatabase } from '../src/read-bot-database.mjs';
import { offlinePlayerId } from '../src/world-save.mjs';

const milestones = {
  stone: 'story/mine_stone', iron: 'story/smelt_iron', diamond: 'story/mine_diamond',
  nether: 'story/enter_the_nether', fortress: 'nether/find_fortress', rods: 'nether/obtain_blaze_rod',
  stronghold: 'story/follow_ender_eye', end: 'story/enter_the_end', dragon: 'end/kill_dragon',
};
const foodDrops = new Map([['pig', 'porkchop'], ['cow', 'beef'], ['mooshroom', 'beef'],
  ['sheep', 'mutton'], ['chicken', 'chicken'], ['rabbit', 'rabbit']]);
const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));

function receipts(db, bot, request, actionId, observedAt) {
  let firstDropMs, firstTwoMs, firstThree, last;
  if (actionId) {
    const dispatchMs = Date.parse(request.requested_at) - observedAt;
    const polls = db.prepare(`
      SELECT request_id, response_json FROM action_requests JOIN action_responses USING (request_id)
      WHERE bot_id = ? AND action_name = 'wait_for_action' AND json_extract(request_json, '$.action_id') = ?
      ORDER BY request_id`);
    for (const row of polls.iterate(bot, actionId)) {
      const reply = JSON.parse(row.response_json);
      const execution = reply.execution ?? reply.structuredContent?.response?.data;
      const progress = execution?.progress;
      if (execution?.state !== 'pending' || execution.actionId !== actionId ||
          progress?.request?.requestId !== request.request_id || row.request_id <= request.request_id) continue;
      const sample = progress.progress;
      const ms = Date.parse(sample?.sampledAt) - observedAt;
      const checkpoint = progress.request.evidence?.checkpoint;
      const gained = request.action_name === 'collect_mob_drop' ? checkpoint?.gained :
        checkpoint?.childAction === 'collect_mob_drop' ? checkpoint.childCheckpoint?.gained : undefined;
      if (!(ms >= dispatchMs) || !Number.isInteger(gained) || gained < 0) continue;
      last = { poll: row.request_id, ms, gained, blocks: Math.round(sample.distanceTravelledBlocks) };
      if (gained >= 1) firstDropMs ??= ms;
      if (gained >= 2) firstTwoMs ??= ms;
      if (gained >= 3) firstThree ??= last;
    }
  }
  return { firstDropMs, firstTwoMs, firstThree, last, continuedMs: firstThree ? last.ms - firstThree.ms : null };
}

function decisions(db, bot, before) {
  const rows = db.prepare(`
    SELECT request_id, action_name, requested_at, request_json, response_json
    FROM action_requests LEFT JOIN action_responses USING (request_id)
    WHERE bot_id = ? AND action_name != 'wait_for_action' ORDER BY request_id`);
  const choices = [];
  let view, lastDusk, observations = 0;
  for (const row of rows.iterate(bot)) {
    const name = row.action_name;
    if (name === 'view_status') {
      const reply = JSON.parse(row.response_json);
      const s = reply?.result?.situation ?? reply?.structuredContent?.response?.data?.result?.situation;
      view = undefined;
      if (s?.gameMode !== 'survival' || s.botId !== bot) continue;
      observations++;
      const tick = s.clock?.timeOfDay;
      if (s.dimension === 'overworld' && s.position?.y >= 58 && tick >= 9000 && tick < BEDTIME_START_TICK &&
          Date.parse(s.observedAt) < before) lastDusk = view = s;
      continue;
    }
    if (!view || name.startsWith('view_')) continue;
    const s = view;
    view = undefined;
    const at = Date.parse(s.observedAt), requested = Date.parse(row.requested_at);
    if (!(requested < before && requested >= at && requested - at <= 30_000)) continue;
    const food = s.vitals?.food, reserve = s.hardcoreReadiness?.autoEdibleFood;
    const decision = { zero: food >= 18 && reserve === 0 };
    choices.push(decision);
    const input = JSON.parse(row.request_json);
    const hunt = name === 'collect_mob_drop' ? input :
      name === 'run_objective' && input.objective?.kind === 'prepare' ? input.objective.hunt : null;
    if (!(food >= 18 && hunt?.count >= 10 && hunt.drop_name && foodDrops.get(hunt.mob_name) === hunt.drop_name)) continue;
    const inventory = Object.create(null);
    for (const stack of s.inventory?.stacks ?? []) inventory[stack.name] = (inventory[stack.name] ?? 0) + stack.count;
    const quarry = s.nearby?.mobs?.find(m => m.name === hunt.mob_name && m.age === 'adult');
    const reply = JSON.parse(row.response_json);
    const action = reply?.execution ?? reply?.structuredContent?.response?.data;
    const accepted = action?.state === 'accepted' && Boolean(action.actionId);
    const tick = s.clock.timeOfDay;
    decision.hunt = {
      request: row.request_id, tick, dispatchMs: requested - at, nightMs: (BEDTIME_START_TICK - tick) * 50,
      health: s.vitals.health, food, reserve, inventory, mob: hunt.mob_name, count: hunt.count,
      distance: quarry?.nearest?.distance ?? null, adults: quarry?.count ?? 0, accepted,
      ...receipts(db, bot, row, accepted && action.actionId, at),
    };
  }
  if (!observations) throw new Error('no-survival-observations');
  return { observations, choices, lastDusk: lastDusk?.observedAt };
}

async function readLife(directory, id) {
  const run = await readJSON(join(directory, 'run.json'));
  if (run.id !== id || !run.bot) throw new Error('invalid-run');
  if (run.hardcore !== true || run.lab) return;
  const result = await readJSON(join(directory, 'result.json'));
  if (!['dead', 'won'].includes(result.state)) return;
  const player = offlinePlayerId(run.bot);
  const data = await readJSON(join(directory, 'server/world/advancements', player + '.json'));
  const earned = Object.keys(milestones).filter(name => data['minecraft:' + milestones[name]]?.done === true);
  const diamond = earned.includes('diamond');
  const before = diamond ? Date.parse(data['minecraft:story/mine_diamond'].criteria?.diamond) : Infinity;
  if (Number.isNaN(before)) throw new Error('missing-diamond-time');
  const files = globSync('bot/*/bots/*/bot-data.sqlite*', { cwd: directory })
    .filter(name => /[.]sqlite(?:([.][0-9a-f]{64})?[.]gz)?$/.test(name));
  if (files.length !== 1) throw new Error('missing-or-ambiguous-database');
  return readBotDatabase(join(directory, files[0]), db => {
    const status = db.prepare('SELECT time_of_day, updated_at FROM bot_status WHERE bot_id = ?').get(run.bot);
    const death = result.death;
    const died = Date.parse(death?.observedAt);
    const age = Math.abs(Date.parse(status?.updated_at) - died);
    const early = result.state === 'dead' && !diamond;
    const highNight = early && death?.dimension === 'overworld' && death.y >= 58 &&
      age <= 12_000 && isBedSleepTime(status.time_of_day);
    return { id, release: run.sourceCommit, earned, diamond, early, highNight, died,
      missingClock: early && !(age <= 12_000), ...decisions(db, run.bot, Number.isFinite(died) ? Math.min(before, died) : before) };
  });
}

function compare(lives, zeroOnly) {
  const group = { bulk: { lives: 0, diamonds: 0 }, other: { lives: 0, diamonds: 0 } };
  for (const life of lives) {
    const choices = life.choices.filter(choice => !zeroOnly || choice.zero);
    if (!choices.length) continue;
    const arm = choices.some(choice => choice.hunt) ? group.bulk : group.other;
    arm.lives++;
    if (life.diamond) arm.diamonds++;
  }
  return group;
}

export async function hardcoreCohort(root) {
  const ids = (await readdir(root)).filter(id => /^[0-9a-f]{12}$/.test(id)).sort();
  const lives = [], errors = [];
  let excluded = 0;
  for (const id of ids) {
    try {
      const life = await readLife(join(root, id), id);
      if (life) lives.push(life);
      else excluded++;
    } catch (error) {
      errors.push({ id, error: error.code ?? (error instanceof SyntaxError ? 'invalid-json' : error.message) });
    }
  }
  const high = lives.filter(life => life.highNight);
  const cases = lives.flatMap(({ id, diamond, highNight, choices }) =>
    choices.filter(choice => choice.hunt).map(({ hunt }) => ({ id, diamond, highNight, ...hunt })));
  return {
    work: { directories: ids.length, lives: lives.length, excluded, errors: errors.length,
      observations: lives.reduce((n, life) => n + life.observations, 0),
      decisions: lives.reduce((n, life) => n + life.choices.length, 0), hunts: cases.length,
      missingGainSamples: cases.filter(c => !c.last).length },
    errors, releases: [...new Set(lives.map(life => life.release))],
    advancements: Object.fromEntries(Object.keys(milestones).map(name => [name, lives.filter(life => life.earned.includes(name)).length])),
    preDiamondDeaths: { total: lives.filter(life => life.early).length, missingClock: lives.filter(life => life.missingClock).length,
      highNight: high.length, withDuskView: high.filter(life => life.lastDusk).length,
      within20Minutes: high.filter(life => life.died - Date.parse(life.lastDusk) <= 1_200_000).length,
      withBulkHunt: high.filter(life => life.choices.some(choice => choice.hunt)).length },
    all: compare(lives, false), highHungerNoReserve: compare(lives, true),
    firstThree: { beforeNominalNight: cases.filter(c => c.firstThree?.ms < c.nightMs).length,
      stillPendingAtNight: cases.filter(c => c.firstThree?.ms < c.nightMs && c.last.ms >= c.nightMs).length,
      after: cases.filter(c => c.firstThree?.ms >= c.nightMs).length, unobserved: cases.filter(c => !c.firstThree).length },
    limits: 'Terminal Hardcore lives only. Height cannot prove exposure. The death clock must be within 12 s. ' +
      'Case times start at the last observation. Night assumes 20 TPS. Gains are pending samples. Cohorts are observational.',
    cases,
  };
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/hardcore-cohort.mjs <archive-root>');
  const report = await hardcoreCohort(process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length || !report.work.lives) process.exitCode = 1;
}
