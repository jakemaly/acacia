import { globSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { recoverSavedFightProof } from '../src/dragon-proof.mjs';
import { hardcoreSituation, resolveHardcoreStage } from '../src/hardcore-stages.mjs';
import { setNavigationPolicyProvider } from '../mine-ai-mcp/src/navigation/mineflayer/navigation-policy.ts';
import { carriedAutoEdibleFood, hardcoreEndSupplies } from '../mine-ai-mcp/src/actions/dragon-loadout.ts';

const require = createRequire(new URL('../mine-ai-mcp/package.json', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const stageActions = new Set(['run_objective', 'enter_end_portal', 'enter_nether_portal',
  'activate_portal', 'locate_stronghold', 'view_blocks']);
const archives = [
  join(homedir(), '.local/share/mine-ai/dba7240359ac'),
  join(root, 'runs/episode-play-prototype/worlds/978bd28e3032'),
  join(root, 'runs/end-kit-verification/portal/c1519705ac6e'),
  join(root, 'runs/stronghold-bed-handoff/worlds/51d8ef92c2c9'),
  join(root, 'runs/stronghold-bed-handoff/worlds/89c5093d9066'),
];

function readRows(directory) {
  const files = globSync('bot/**/bot-data.sqlite', { cwd: directory });
  if (files.length !== 1) throw new Error(`Expected one recorded bot action database in ${directory}`);
  const db = new DatabaseSync(join(directory, files[0]), { readOnly: true });
  try {
    return db.prepare(`
      SELECT request_id AS id, responded_at AS at, response_json AS response
      FROM action_requests JOIN action_responses USING (request_id)
      ORDER BY responded_at, request_id
    `).all();
  } finally {
    db.close();
  }
}

function withReadiness(status, registry, navigation) {
  if (status.hardcoreReadiness || !Array.isArray(status.inventory?.stacks) || !Array.isArray(navigation?.scaffold_blocks))
    return status;
  const bot = { registry, inventory: { items: () => status.inventory.stacks.filter(
    stack => stack.location === 'main' || stack.location === 'hotbar',
  ) } };
  setNavigationPolicyProvider(bot, () => navigation);
  return { ...status, hardcoreReadiness: { autoEdibleFood: carriedAutoEdibleFood(bot), entryKit: hardcoreEndSupplies(bot) } };
}

async function replay(directory) {
  const outcome = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  const activity = (await readFile(join(directory, 'activity.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const proof = await recoverSavedFightProof(directory, manifest);
  const savedKill = proof && activity.find(event => event.type === 'dragon_fight_verified' && event.evidence === proof);
  const death = activity.find(event => event.type === 'death');
  const registry = require('minecraft-data')(manifest.version);
  if (!registry) throw new Error(`Unsupported archive version ${manifest.version} in ${directory}`);
  const rows = readRows(directory);
  const receipts = new Map();
  const receiptWindow = new Map();
  const samples = [];
  const transitions = [];
  let previous;
  let stage;
  for (const row of rows) {
    const reply = JSON.parse(row.response);
    const payload = reply.structuredContent;
    const data = payload?.response?.data;
    const action = data?.state === 'settled' ? data : reply.execution;
    const id = action?.actionId ?? row.id;
    const result = action?.state === 'settled' ? action.output?.result : data?.action !== 'view_status' && data?.result;
    if (result && !receipts.has(id)) {
      const receipt = { id, at: row.at, result };
      receipts.set(id, receipt);
      if (stageActions.has(action?.output?.action ?? data?.action)) {
        receiptWindow.set(id, receipt);
        if (receiptWindow.size > 24) receiptWindow.delete(receiptWindow.keys().next().value);
      }
    }
    if (data?.action !== 'view_status') continue;
    const raw = hardcoreSituation(payload);
    if (!raw) continue;
    const status = withReadiness(raw, registry, data?.survivalPolicy?.effective?.navigation);
    const terminal = [death, savedKill].some(event => event?.time && Date.parse(event.time) <= Date.parse(row.at));
    const selection = resolveHardcoreStage({ status, foreground: payload.foreground, survival: data.survival,
      previous, receipts: [...receiptWindow.values()], now: Date.parse(row.at), terminal });
    const count = matcher => (status.inventory?.stacks ?? []).reduce((sum, item) =>
      sum + (matcher(item.name) ? item.count : 0), 0);
    const sample = {
      at: status.observedAt, dimension: status.dimension, owner: status.activity?.owner,
      grounded: status.position?.onGround, busySurvival: data.survival?.dangers?.some(danger => danger.unresolved && !danger.stale),
      unsettled: Boolean(payload.foreground?.active || payload.foreground?.awaitingResult),
      rods: count(name => name === 'blaze_rod'), eyes: count(name => name === 'ender_eye'),
      beds: count(name => name.endsWith('_bed')), selection: selection?.stage ?? null,
      canRotate: selection?.canRotate ?? false, terminal,
      hasNativeOrDerivedReadiness: Boolean(status.hardcoreReadiness),
    };
    if (selection) {
      previous = selection.progress;
      if (stage !== selection.stage && (!stage || selection.canRotate)) {
        stage = selection.stage;
        if (stage === 'stronghold') previous = { ...previous, strongholdDeparted: true };
        transitions.push({ at: sample.at, stage, dimension: sample.dimension, rods: sample.rods,
          eyes: sample.eyes, beds: sample.beds, observedIdle: selection.canRotate });
      }
    }
    samples.push(sample);
  }
  const typed = [...receipts.values()].flatMap(({ at, result }) => result.objective?.verified
    ? [{ at, kind: result.objective.kind, status: result.status, facts: result.objective.verified }] : []);
  return { id: manifest.id, directory, samples, transitions, typed,
    responseCount: rows.length, receiptCount: receipts.size, outcome: outcome.state, savedKill, death };
}

function checksFor(run) {
  const { samples, transitions, typed } = run;
  const checks = [];
  const check = (name, observed, success) => checks.push({ name, result: !observed ? 'unobserved' : success ? 'pass' : 'fail' });
  const busy = samples.filter(sample => sample.unsettled);
  check('A busy or uncollected action cannot rotate the session', busy.length, !busy.some(sample => sample.canRotate));
  const sampledAfterTerminal = samples.filter(sample => sample.terminal);
  if (sampledAfterTerminal.length)
    check('Terminal observations yield no further selection', true, !sampledAfterTerminal.some(sample => sample.selection));
  if (run.id === 'dba7240359ac') {
    const entry = typed.find(receipt => receipt.kind === 'nether_portal' && receipt.facts.arrived === 'the_nether');
    const arrived = entry && samples.find(sample => sample.at >= entry.at && sample.dimension === 'the_nether');
    check('Starter equipment opens the Nether assignment', samples.length, ['establish', 'nether_entry']
      .every((stage, index) => transitions[index]?.stage === stage));
    check('Recorded Nether crossing selects blaze materials', arrived, arrived?.selection === 'blaze_materials');
    const partial = typed.find(receipt => receipt.kind === 'fortress_sortie' && receipt.facts.returned && receipt.facts.rods === 3);
    const returned = partial && samples.find(sample => sample.at >= partial.at && sample.dimension === 'overworld' && sample.rods === 3);
    check('An early return with three rods leaves the blaze assignment open', returned, returned?.selection === 'blaze_materials');
  }
  if (run.id === '978bd28e3032') {
    const nether = samples.find(sample => sample.dimension === 'the_nether' && sample.rods === 8);
    const airborne = samples.find(sample => sample.dimension === 'overworld' && sample.rods === 8 && sample.grounded === false);
    const overworld = samples.find(sample => sample.dimension === 'overworld' && sample.rods === 8 &&
      sample.grounded && sample.owner === 'idle' && !sample.unsettled && !sample.busySurvival);
    check('Eight rods while still in the Nether do not complete the return', nether, nether?.selection === 'blaze_materials');
    check('The first airborne Overworld snapshot holds off the handoff', airborne, !airborne?.canRotate);
    check('An idle return with eight rods starts End preparation', overworld,
      overworld?.selection === 'end_kit' && overworld.canRotate);
    const eyesOnly = samples.find(sample => sample.dimension === 'overworld' && sample.eyes >= 15 && sample.beds < 12);
    check('Enough Eyes alone do not start the stronghold route', eyesOnly, eyesOnly?.selection === 'end_kit');
  }
  if (run.id === 'c1519705ac6e') {
    const short = samples.find(sample => sample.dimension === 'overworld' && sample.beds === 11 && sample.hasNativeOrDerivedReadiness);
    const ready = samples.find(sample => sample.dimension === 'overworld' && sample.beds === 12 && sample.hasNativeOrDerivedReadiness);
    check('Eleven beds cannot satisfy the entry kit', short, short?.selection === 'end_kit');
    check('Twelve beds with the full kit and the open portal allow entry', ready, ready?.selection === 'stronghold');
  }
  if (['51d8ef92c2c9', '89c5093d9066'].includes(run.id)) {
    const kit = samples.find(sample => sample.dimension === 'overworld' && sample.beds >= 12 && sample.eyes >= 15);
    check('Full supplies and Eyes select the stronghold', kit, kit?.selection === 'stronghold');
    const end = samples.find(sample => sample.dimension === 'the_end');
    check('Positioned End arrival selects the bed cycle', end, end?.selection === 'dragon_bed' &&
      transitions.some(item => item.stage === 'dragon_bed' && item.observedIdle));
  }
  if (run.id === '51d8ef92c2c9') {
    const partial = typed.find(receipt => receipt.kind === 'dragon_fight' && receipt.facts.bedsUsed === 5 &&
      receipt.facts.dragonDeathObserved === false);
    check('A five-bed partial fight with no Java proof is never terminal', partial, !run.savedKill);
    const recovery = partial && samples.find(sample => sample.at >= partial.at && sample.beds === 6 &&
      sample.grounded && sample.owner === 'idle' && !sample.unsettled && !sample.busySurvival);
    check('Post-fight observations select the recovery assignment when supplies run out', recovery,
      recovery?.selection === 'dragon_recovery' && recovery.canRotate && !recovery.terminal);
  }
  if (run.id === '89c5093d9066') {
    const kill = typed.find(receipt => receipt.kind === 'dragon_fight' && receipt.facts.oneCycle === true &&
      receipt.facts.dragonHealthAtStart === 200);
    check('Typed full-health one-cycle precedes independent Java verification', kill && run.savedKill,
      kill?.at < run.savedKill?.time);
    const beforeSave = kill && run.savedKill && samples.filter(sample => sample.at >= kill.at && sample.at < run.savedKill.time);
    check('Settled one-cycle keeps the fight assignment until Java proof', beforeSave?.length,
      beforeSave?.every(sample => sample.selection === 'dragon_bed' && !sample.terminal));
  }
  return checks;
}

const paths = process.argv.slice(2);
const report = await Promise.all((paths.length ? paths.map(path => resolve(path)) : archives).map(async directory => {
  try {
    const run = await replay(directory);
    const { id, responseCount, receiptCount, samples, transitions, outcome, savedKill, death } = run;
    return { id, directory, responseCount, receiptCount, outcome, sampleCount: samples.length,
      archivedReadinessSamples: samples.filter(sample => sample.hasNativeOrDerivedReadiness).length, transitions,
      checks: checksFor(run), ...(savedKill && { savedKill }), ...(death && { death: death.time }) };
  } catch (error) {
    return { directory, error: error.message };
  }
}));
console.log(JSON.stringify({ schema: 1, report }, null, 2));
if (report.some(run => run.error || run.checks.some(check => check.result === 'fail'))) process.exitCode = 1;
