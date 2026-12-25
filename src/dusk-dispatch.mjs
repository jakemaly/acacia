import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bulkFoodOrder, planHunt, provision } from './dusk.mjs';
import { offlinePlayerId } from './world-save.mjs';

export async function dispatchDusk({ directory, trial, objective, observe, record, ...actions }) {
  if (!trial || trial.policy === 'control' || !bulkFoodOrder(objective)) return;
  const status = await observe();
  const plan = planHunt(trial.policy, objective, status);
  if (!plan) return;
  const player = status.response.data.result.situation.botId;
  const file = join(directory, 'server', 'world', 'advancements', offlinePlayerId(player) + '.json');
  const awards = await readFile(file, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (awards?.['minecraft:story/mine_diamond']?.done || awards?.['minecraft:story/enter_the_nether']?.done) return;
  const receipt = { ...trial, objective, plan, started: Date.now() };
  try {
    await writeFile(join(directory, 'dusk-order.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx', flush: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { deferred: 'This life has already spent its dusk hunt. Inspect carried food, pending receipts and nearby shelter before choosing another task.' };
  }
  record('dusk_order', receipt);
  const output = await provision({ plan, record, ...actions });
  await writeFile(join(directory, 'dusk-result.json'), JSON.stringify({
    ...receipt, steps: output.steps, finished: Date.now(),
  }), { flag: 'wx', mode: 0o600, flush: true });
  return output;
}

export async function finishDuskTrial(directory, bot, trial) {
  const optional = async file => readFile(file, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const receipt = await optional(join(directory, 'dusk-result.json'));
  const awards = await optional(join(directory, 'server/world/advancements', offlinePlayerId(bot) + '.json'));
  const at = awards?.['minecraft:story/mine_diamond']?.criteria?.diamond;
  const issued = receipt?.steps?.[0];
  const applied = Boolean(issued?.id && issued.state === 'settled' && receipt?.campaign === trial.campaign &&
    receipt.policy === trial.policy && issued.objective.hunt.count === receipt.plan.objective.hunt.count);
  const acquired = Date.parse(at);
  return { ...trial, applied, ...(applied && { action: issued.id }),
    diamond: awards ? awards['minecraft:story/mine_diamond']?.done === true : null,
    duringSequence: applied && acquired >= Math.floor(receipt.started / 1000) * 1000 &&
      acquired <= receipt.finished && receipt.steps.at(-1)?.objective.kind === 'mine' &&
      receipt.steps.at(-1).status === 'succeeded' };
}
