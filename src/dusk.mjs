import { randomUUID } from 'node:crypto';
import { followAction } from './action-wait.mjs';

const foods = new Map([['pig', 'porkchop'], ['cow', 'beef']]);
const night = 12542;
const carried = (status, name) => status.inventory.stacks.reduce((n, item) => n + (item.name === name ? item.count : 0), 0);

export function bulkFoodOrder(objective) {
  const hunt = objective?.hunt;
  return objective?.kind === 'prepare' && Object.keys(objective).length === 2 &&
    foods.has(hunt?.mob_name) && foods.get(hunt.mob_name) === hunt.drop_name &&
    Number.isSafeInteger(hunt.count) && hunt.count >= 10 && !hunt.camp_spawner;
}

function safe(payload) {
  const data = payload?.response?.data;
  const status = data?.result?.situation;
  const { foreground } = payload ?? {};
  const age = Date.now() - Date.parse(status?.observedAt);
  return data?.result?.status === 'succeeded' && age >= -1000 && age < 5000 &&
    status.gameMode === 'survival' && status.dimension === 'overworld' &&
    foreground?.active === null && foreground.awaitingResult === null && !foreground.storageError &&
    status.activity?.owner === 'idle' && status.activity.activeAction === null &&
    status.position?.onGround === true && !status.position.inWater && !status.position.inLava &&
    !status.vitals?.burning && status.vitals?.health >= 16 && status.vitals.food >= 16 &&
    status.nearby?.hostiles?.length === 0 && !status.clock?.sleeping &&
    !data.survival?.dangers?.some(danger => danger.unresolved && !danger.stale) ? status : undefined;
}

export function planHunt(policy, objective, payload) {
  const status = safe(payload);
  if (!status || !bulkFoodOrder(objective)) return;
  const tick = status.clock?.timeOfDay;
  const { hunt } = objective;
  const herd = status.nearby.mobs?.find(mob => mob.name === hunt.mob_name && mob.age === 'adult');
  if (!(tick >= 9000 && tick <= 12080 && status.position.y >= 58 && status.vitals.food >= 18 &&
    status.hardcoreReadiness?.autoEdibleFood === 0 && herd?.nearest?.distance <= 48 &&
    Array.isArray(status.inventory?.stacks) && carried(status, 'furnace') && carried(status, 'coal') &&
    carried(status, 'iron_pickaxe') && !carried(status, hunt.drop_name) &&
    !status.inventory.stacks.some(item => /^(diamond($|_)|blaze_rod$|ender_eye$|obsidian$)/.test(item.name)))) return;
  if (policy === 'control') return { objective, tick };
  if (!['dusk-v1', 'dusk-v2'].includes(policy)) throw new Error('Unknown dusk policy.');
  const count = policy === 'dusk-v1' ? 3 : 1;
  return { objective: { kind: 'prepare', hunt: { ...hunt, count } }, tick,
    hostLimitMs: Math.min(45_000, (night - tick) * 50 - 15_000) };
}

export async function provision({ plan, call, record, onAccepted, onSettled, onProgress, isTransportFailure }) {
  const steps = [];
  const read = async (name, params = {}) => (await call(name, { ...params,
    rationale: 'Verify the next provisioning step.', response_format: 'json' })).structuredContent;
  const observe = async () => safe(await read('view_status'));
  const submit = async (objective, hostLimitMs) => {
    const result = await followAction({ name: 'run_objective', hostLimitMs, call, onProgress, isTransportFailure,
      reviewForModel: false, args: { objective, response_format: 'json', submission_id: randomUUID(),
        rationale: 'Gather food, cook confirmed pickups and reach a surveyed diamond before a long surface trip.' },
      onAccepted: data => onAccepted?.(data, objective), onSettled });
    const data = result.structuredContent?.response?.data;
    const step = { objective, id: data?.actionId, state: data?.state, status: data?.output?.result?.status };
    steps.push(step);
    record('dusk_step', step);
    return result;
  };
  const settled = result => result.structuredContent?.response?.data?.state === 'settled';
  const food = plan.objective.hunt.drop_name;
  let result = await submit(plan.objective, plan.hostLimitMs);
  if (!settled(result)) return { steps, result };
  let status = await observe();
  const amount = status && Math.min(2, carried(status, food));
  if (!amount || !carried(status, 'coal') || !carried(status, 'furnace')) return { steps, result };
  result = await submit({ kind: 'prepare', smelt: { temporary_workstation: true, item_name: food,
    count: amount, fuel_item_name: 'coal' } }, 35_000);
  if (!settled(result)) return { steps, result };
  status = await observe();
  if (!status || !carried(status, 'cooked_' + food) || !carried(status, 'iron_pickaxe')) return { steps, result };
  const survey = await read('view_blocks', { find: { block_names: ['diamond_ore', 'deepslate_diamond_ore'], limit: 16 } });
  const blocks = survey?.response?.data?.result?.blocks;
  const seam = blocks?.find?.flatMap(group => group.listed).filter(ore =>
    (ore.name === 'diamond_ore' || ore.name === 'deepslate_diamond_ore') &&
    [ore.x, ore.y, ore.z].every(Number.isSafeInteger) && ore.y < status.position.y - 6 && ore.distance <= 100)
    .sort((a, b) => a.distance - b.distance)[0];
  if (!seam || blocks.dimension !== 'overworld' || !await observe()) return { steps, result };
  result = await submit({ kind: 'mine', approach: [{ x: seam.x, y: seam.y, z: seam.z,
    range: 1, dig: true, scaffold: true, build: false }], targets: [{ block_name: seam.name, count: 1,
      scaffold: true, allow_full_inventory: false, on_tool_loss: 'stop' }] }, 135_000);
  return { steps, result };
}
