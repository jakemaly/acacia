import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runId } from './history.mjs';

function readBudget(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const { campaign, release, policy, limit, deadline, claims } = data;
  if (typeof campaign !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(campaign) ||
      !Number.isSafeInteger(limit) || limit < 0 ||
      !Array.isArray(claims) || claims.length > limit || claims.length !== new Set(claims).size ||
      claims.some(id => typeof id !== 'string' || !runId.test(id)) ||
      typeof deadline !== 'string' || !Number.isFinite(Date.parse(deadline)) ||
      new Date(deadline).toISOString() !== deadline.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z') ||
      (limit > 0 && (typeof release !== 'string' || !/^[a-f0-9]{40}$/.test(release) ||
        !['control', 'dusk-v1', 'dusk-v2'].includes(policy)))) throw new Error('Invalid live budget.');
  return data;
}

function persist(path, data) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const directory = openSync(dirname(path), 'r');
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temp, path);
    fsyncSync(directory);
  } finally {
    closeSync(directory);
    rmSync(temp, { force: true });
  }
}

export function openLiveBudget(path) {
  let data;
  try { data = readBudget(path); }
  catch { console.error('Could not read a valid live budget. New lives are on hold.'); }
  const expires = Date.parse(data?.deadline);
  const trial = data?.limit > 0 ? Object.freeze({ campaign: data.campaign, release: data.release, policy: data.policy }) : undefined;
  function holdReason() {
    if (!data) return 'invalid';
    if (Date.now() >= expires) return 'expired';
    if (data.claims.length >= data.limit) return 'exhausted';
  }
  function summary() {
    if (!data) return { held: true, reason: 'invalid' };
    const { campaign, limit, deadline, claims } = data;
    const reason = holdReason();
    return { campaign, ...trial, limit, deadline, used: claims.length, held: Boolean(reason), reason };
  }
  function admit(id, resume, savedTrial) {
    if (!data || Date.now() >= expires) throw new Error('Live budget is unavailable or expired.');
    if (resume && savedTrial === undefined && !data.claims.includes(id)) return;
    if (resume) {
      if (!data.claims.includes(id) || !isDeepStrictEqual(trial, savedTrial)) {
        throw new Error('The saved trial does not match this campaign.');
      }
    } else if (data.claims.length >= data.limit || data.claims.includes(id)) {
      throw new Error('Live budget has no available lives.');
    }
    try {
      if (!isDeepStrictEqual(readBudget(path), data)) throw new Error('Budget changed during this campaign.');
      if (!resume) {
        data = { ...data, claims: [...data.claims, id] };
        persist(path, data);
      }
    } catch {
      data = undefined;
      throw new Error('Live budget could not be verified or saved. Admission is on hold.');
    }
    if (Date.now() >= expires) throw new Error('Live budget expired before launch.');
    return trial;
  }
  function enforceDeadline(run) {
    let timer;
    const check = () => {
      const left = expires - Date.now();
      if (left > 0) timer = setTimeout(check, Math.min(left, 5000)).unref();
      else void run.stop().catch(error => console.error('Could not stop a live trial at its deadline:', error.message));
    };
    check();
    return () => clearTimeout(timer);
  }
  return { summary, admit, enforceDeadline, get held() { return Boolean(holdReason()); }, get remainingMs() { return expires - Date.now(); } };
}
