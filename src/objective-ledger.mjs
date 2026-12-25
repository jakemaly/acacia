import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const objectiveLedgerFile = 'objective-ledger.json';
const kinds = new Set(['journey', 'prepare', 'mine', 'build', 'nether_portal', 'fortress_sortie', 'pearls', 'stronghold', 'dragon_fight']);
const states = new Set(['admitted', 'running', 'suspended', 'resuming', 'stopping', 'succeeded', 'partial', 'failed', 'cancelled', 'unknown']);
const dimensions = new Set(['overworld', 'the_nether', 'the_end', 'minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end']);
const fortressEvidence = new Set(['blaze', 'nether_bricks', 'nether_brick_fence', 'nether_brick_stairs']);
const openStates = new Set(['admitted', 'running', 'suspended', 'resuming', 'stopping', 'unknown']);
const actionId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function point(p) {
  if (p && [p.x, p.y, p.z].every(axis => Number.isFinite(axis) && Math.abs(axis) <= 30_000_000)) {
    return { x: p.x, y: p.y, z: p.z };
  }
}

function safeFacts(source) {
  if (!source || typeof source !== 'object') return;
  const facts = {};
  for (const name of ['portal', 'returnPortal', 'frame']) {
    const value = point(source[name]);
    if (value) facts[name] = value;
  }
  const fortress = point(source.fortress?.position);
  if (fortress && fortressEvidence.has(source.fortress.kind)) facts.fortress = { kind: source.fortress.kind, position: fortress };
  for (const name of ['rods', 'pearls', 'target', 'crystalsDestroyed', 'loadedCrystalsRemaining', 'bedDamage', 'dragonHealth']) {
    if (Number.isFinite(source[name]) && source[name] >= 0) facts[name] = source[name];
  }
  for (const name of ['returned', 'activated', 'dragonDeathObserved']) {
    if (typeof source[name] === 'boolean') facts[name] = source[name];
  }
  for (const name of ['dimension', 'from', 'arrived']) {
    if (dimensions.has(source[name])) facts[name] = source[name];
  }
  if (Object.keys(facts).length) return facts;
}

function safeEntry(value) {
  if (!value || !kinds.has(value.kind) || !states.has(value.state) || !actionId.test(value.id ?? '') ||
      !/^[a-f0-9]{64}$/.test(value.method ?? '') || !Number.isFinite(Date.parse(value.at))) return;
  const entry = { id: value.id, kind: value.kind, state: value.state, method: value.method, at: new Date(value.at).toISOString() };
  for (const field of ['completed', 'total']) {
    if (Number.isSafeInteger(value[field]) && value[field] >= 0) entry[field] = value[field];
  }
  const p = point(value.position);
  if (p && dimensions.has(value.position.dimension)) entry.position = { ...p, dimension: value.position.dimension };
  const facts = safeFacts(value.facts);
  if (facts) entry.facts = facts;
  return entry;
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  return value;
}

export async function openObjectiveLedger(directory, onError = () => {}) {
  const path = join(directory, objectiveLedgerFile);
  let entries = [];
  const manifest = await readFile(join(directory, 'run.json'), 'utf8').then(JSON.parse).catch(() => null);
  const world = /^[a-f0-9]{12}$/.test(manifest?.id ?? '') && typeof manifest.seed === 'string' && /^-?\d{1,19}$/.test(manifest.seed)
    ? { id: manifest.id, seed: manifest.seed } : undefined;
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error('Unsupported objective ledger.');
    if (saved.world && (!world || saved.world.id !== world.id || saved.world.seed !== world.seed)) {
      throw new Error('The objective ledger belongs to another world.');
    }
    entries = saved.entries.map(safeEntry).filter(Boolean).slice(-24);
  } catch (error) { if (error.code !== 'ENOENT') onError(error); }

  const lookup = id => entries.find(entry => entry.id === id);
  async function save(value) {
    const entry = safeEntry({ ...value, at: new Date().toISOString() });
    if (!entry) return;
    entries = [...entries.filter(item => item.id !== entry.id), entry].slice(-24);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, world, entries }), { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) { onError(error); }
    finally { await rm(temporary, { force: true }).catch(onError); }
  }
  function retryAdvice(objective) {
    const method = createHash('sha256').update(JSON.stringify(ordered(objective))).digest('hex');
    if (entries.slice(-6).filter(e => e.method === method && ['partial', 'failed'].includes(e.state)).length >= 2) {
      return 'The same method has failed or only partly completed at least twice. Choose a different route or premise using current evidence.';
    }
    return '';
  }
  return {
    retryAdvice,
    emptyHuntsHere({ position, dimension, pearls }) {
      const hunts = entries.filter(e => e.kind === 'pearls').slice(-2);
      return hunts.length === 2 && hunts.every(e => e.position && position &&
        ['partial', 'failed'].includes(e.state) && e.facts?.pearls === pearls &&
        e.position.dimension.replace(/^minecraft:/, '') === dimension &&
        Math.hypot(position.x - e.position.x, position.y - e.position.y, position.z - e.position.z) <= 12);
    },
    async admitted(id, objective) {
      if (lookup(id)) return;
      const method = createHash('sha256').update(JSON.stringify(ordered(objective))).digest('hex');
      await save({ id, kind: objective.kind, method, state: 'admitted' });
    },
    async progressed(sample) {
      const previous = lookup(sample.actionId);
      if (!previous || !openStates.has(previous.state)) return;
      const { state, completed, total, position } = sample;
      if (!states.has(state) || (state === previous.state && completed === previous.completed && total === previous.total)) return;
      await save({ ...previous, state, completed, total, position: position ?? previous.position });
    },
    async settled(id, result) {
      const previous = lookup(id);
      if (!previous || !result || !states.has(result.status) || openStates.has(result.status)) return;
      if (!openStates.has(previous.state)) return;
      if (result.status === 'failed' && typeof result.error === 'string' && result.error.startsWith('[RUNTIME_INTERRUPTED]')) {
        if (previous.state !== 'unknown') await save({ ...previous, state: 'unknown' });
        return;
      }
      const objective = result.objective;
      const steps = Array.isArray(objective?.steps) ? objective.steps : undefined;
      const completed = steps?.filter(step => step.status === 'succeeded').length ?? previous.completed;
      const total = result.status === 'succeeded' ? steps?.length ?? previous.total : previous.total;
      await save({ ...previous, state: result.status, completed, total, position: objective?.position ?? previous.position, facts: objective?.verified });
    },
    async reconcile(foreground) {
      if (!foreground || !Object.hasOwn(foreground, 'active') || !Object.hasOwn(foreground, 'awaitingResult') || foreground.storageError) return;
      const active = foreground.active ?? foreground.awaitingResult;
      for (const entry of entries.filter(item => openStates.has(item.state) && item.id !== active?.actionId)) {
        if (entry.state !== 'unknown') await save({ ...entry, state: 'unknown' });
      }
    },
    summary(objective, since = 0) {
      const recent = entries.filter(entry => Date.parse(entry.at) >= since).slice(-6);
      if (!recent.length) return '';
      const lines = recent.map(e => `${e.kind} ${e.id}: ${e.state}${e.total ? `, ${e.completed ?? 0}/${e.total} verified steps` : ''} (${e.at})` +
        `${e.position ? ` ${e.position.dimension} ${Math.floor(e.position.x)},${Math.floor(e.position.y)},${Math.floor(e.position.z)}` : ''}` +
        `${e.facts ? ` ${JSON.stringify(e.facts)}` : ''}`);
      const advice = objective && retryAdvice(objective);
      if (advice) lines.push(advice);
      return `Recorded objective history. Only the current world observation can confirm present conditions.\n${lines.join('\n')}`;
    },
  };
}
