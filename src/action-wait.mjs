const maxObjectiveMs = 15 * 60_000;
const cleanupObservationMs = 30_000;
const reviewIntervalMs = 30_000;

function progressMeasure(action, checkpoint) {
  switch (action) {
    case 'run_objective': return objectiveProgress(checkpoint);
    case 'navigate': return Number.isFinite(checkpoint?.remainingDistance) ? -checkpoint.remainingDistance : undefined;
    case 'build_structure': return checkpoint?.correct;
    case 'collect_block': return checkpoint?.gained;
    case 'stronghold_stairs': return checkpoint?.depth;
    case 'hunt_endermen_under_umbrella':
      if (checkpoint?.phase === 'fighting' && Number.isSafeInteger(checkpoint.attacks) && checkpoint.attacks >= 0 &&
          Number.isSafeInteger(checkpoint.killsObserved) && checkpoint.killsObserved >= 0) {
        return checkpoint.attacks + checkpoint.killsObserved;
      }
      return undefined;
    case 'collect_mob_drop':
      if (checkpoint?.phase === 'collecting' && Number.isFinite(checkpoint.gained) && Number.isFinite(checkpoint.targetDeathsObserved)) {
        return checkpoint.gained + checkpoint.targetDeathsObserved;
      }
      return undefined;
    default: return undefined;
  }
}

function objectiveProgress(checkpoint) {
  if (!Number.isSafeInteger(checkpoint?.completed)) return;
  const step = Number.isSafeInteger(checkpoint.step) ? checkpoint.step : checkpoint.completed;
  const child = checkpoint.childAction;
  const progress = progressMeasure(child === 'run_objective' ? undefined : child, checkpoint.childCheckpoint);
  if (!Number.isFinite(progress)) return;
  return step * 1_000_000 + Math.max(-99_999, Math.min(99_999, progress));
}

function usedPickaxe(duringWait) {
  return duringWait.toolChanges?.some(change =>
    change.class === 'pickaxe' && change.reason === 'durability_used' && change.before.slot === change.now.slot);
}

function approachedQuarry(checkpoint, quarry, travelling) {
  const { phase, selectedTargetId: target, selectedTargetDistance: distance } = checkpoint ?? {};
  if (phase !== 'collecting' || !Number.isSafeInteger(target) || !Number.isFinite(distance)) {
    quarry.target = null;
    return false;
  }
  const sameTarget = target === quarry.target;
  const previous = quarry.closest.get(target) ?? Infinity;
  quarry.target = target;
  if (!sameTarget || !travelling) {
    quarry.closest.set(target, Math.min(previous, distance));
    return false;
  }
  if (previous - distance < 2) return false;
  quarry.closest.set(target, distance);
  return true;
}

function survivalSummary(survival) {
  if (!survival) return '';
  const response = survival.response;
  const dangers = (survival.dangers ?? []).filter(danger => danger.unresolved)
    .map(danger => `${danger.reflex}${danger.stale ? ' (stale)' : ''}`);
  const lines = [
    survival.summary && `Survival state: ${survival.summary}.`,
    survival.owner?.current && `Body owner: ${survival.owner.current}.`,
    response && `Automatic response: ${response.kind}, phase ${response.phase}.`,
    dangers.length && `Unresolved dangers: ${dangers.join(', ')}.`,
  ].filter(Boolean);
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

function handoff(result, actionId, reason, extra = {}) {
  const text = `Action ID: ${actionId}\n\n${reason} Retrieve the result with wait_for_action before giving replacement work.`;
  return { ...result, content: [{ type: 'text', text }], isError: true,
    structuredContent: { ...result.structuredContent, handoff: { actionId, reason, ...extra } } };
}

export async function followAction({ name, args, executionLimit, hostLimitMs = maxObjectiveMs, pollMs = 2000, call, onAccepted, onProgress, onSettled, reviewForModel = true,
  isTransportFailure = () => false }) {
  const { wait_timeout_ms: _wait, execution_timeout_ms: _deadline, response_format, ...submission } = args;
  const nativeLimit = Number.isFinite(executionLimit) ? Math.min(executionLimit, maxObjectiveMs) : undefined;
  const limit = Math.min(hostLimitMs, nativeLimit ?? maxObjectiveMs);
  if (!Number.isFinite(limit) || limit <= 0) throw new RangeError('Invalid foreground action budget.');
  let result = await call(name, {
    ...submission, response_format: 'json', ...(nativeLimit && { execution_timeout_ms: nativeLimit }),
  });
  let data = result.structuredContent?.response?.data;
  if (data?.state !== 'accepted') return result;
  await onAccepted?.(data);

  const { actionId } = data;
  const wait = (timeout_ms, response_format = 'json') => call('wait_for_action', {
    action_id: actionId, timeout_ms, response_format, rationale: 'Follow the current objective.',
  });
  const deadline = performance.now() + limit;
  let cleanupUntil = nativeLimit === limit ? deadline + cleanupObservationMs : undefined;
  let previousHealth;
  let suspendedSince, bestProgress, progressSince;
  let farthestMiningDistance = 0;
  const quarry = { target: null, closest: new Map() };
  while (true) {
    if (cleanupUntil === undefined && performance.now() >= deadline) {
      let cancellation;
      try {
        cancellation = await call('cancel_foreground_action', {
          action_id: actionId, reason: 'Objective execution time limit reached.',
          rationale: 'Release the current objective safely.', response_format: 'json',
        });
      } catch (error) {
        if (!isTransportFailure(error)) throw error;
        return handoff(result, actionId, 'Lost connection while requesting cancellation.');
      }
      if (cancellation.isError) return handoff(cancellation, actionId, 'The runtime did not confirm cancellation.');
      cleanupUntil = performance.now() + cleanupObservationMs;
    }
    const remaining = (cleanupUntil ?? deadline) - performance.now();
    if (remaining <= 0) return handoff(result, actionId, 'The runtime has not returned the final result after the execution deadline.');
    try {
      result = await wait(Math.min(pollMs, Math.ceil(remaining)));
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      return handoff(result, actionId, 'Lost connection while following the action.');
    }
    data = result.structuredContent?.response?.data;
    if (data?.code === 'PROGRESS_UNAVAILABLE') {
      progressSince = undefined;
      continue;
    }
    if (data?.state !== 'pending') break;
    const { progress, request } = data.progress ?? {};
    const checkpoint = request?.evidence?.checkpoint;
    await onProgress?.({ actionId, state: progress?.state, phase: checkpoint?.phase, position: progress?.current,
      remainingDistance: checkpoint?.remainingDistance, gained: checkpoint?.gained, furnaceOutput: checkpoint?.furnaceOutput,
      correct: checkpoint?.correct, requested: checkpoint?.requested, health: data.vitalsDuringWait?.healthAfter,
      ...(name === 'run_objective' && { step: checkpoint?.step, completed: checkpoint?.completed, childAction: checkpoint?.childAction }),
    });
    if (!reviewForModel) continue;
    const vitals = data.vitalsDuringWait;
    const health = vitals?.healthAfter;
    const recentlyHurt = Number.isFinite(health) &&
      ((Number.isFinite(vitals?.healthBefore) && health < vitals.healthBefore) ||
       (Number.isFinite(previousHealth) && health < previousHealth));
    previousHealth = health;
    const critical = Number.isFinite(health) && health <= 8;
    const wounded = Number.isFinite(health) && health <= 12 &&
      (recentlyHurt || ['threatened', 'responding'].includes(data.survival?.summary));
    const now = performance.now();
    suspendedSince = progress?.state === 'suspended' ? suspendedSince ?? now : undefined;
    const sustainedSuspension = suspendedSince !== undefined && now - suspendedSince >= reviewIntervalMs;
    const measure = progressMeasure(name, checkpoint);
    if (progress?.state === 'running') {
      const active = name === 'run_objective' ? checkpoint?.childAction : name;
      const interval = data.duringWait;
      const uninterrupted = interval?.suspendedMs === 0;
      const travelled = uninterrupted && interval.distanceTravelledBlocks > 0 && progress.movementCoverage?.complete;
      const miningUninterrupted = active === 'collect_block' && uninterrupted;
      const miningDistance = active === 'collect_block' && travelled && Number.isFinite(progress.distanceFromStartBlocks)
        ? progress.distanceFromStartBlocks - progress.reflexDistanceBlocks : 0;
      const advancedMiningRoute = miningDistance >= farthestMiningDistance + 2;
      if (advancedMiningRoute) farthestMiningDistance = miningDistance;
      const advancedHunt = active === 'collect_mob_drop' && approachedQuarry(
        name === 'run_objective' ? checkpoint.childCheckpoint : checkpoint, quarry,
        travelled && interval.reflexDistanceBlocks === 0);
      if (!Number.isFinite(measure)) progressSince = undefined;
      else if (progressSince === undefined || measure >= bestProgress + (name === 'navigate' ? 2 : 1)) {
        bestProgress = measure;
        progressSince = now;
      } else if (advancedMiningRoute || advancedHunt || (miningUninterrupted && usedPickaxe(interval))) {
        progressSince = now;
      }
    }
    const noProgress = progress?.state === 'running' && progressSince !== undefined && now - progressSince >= reviewIntervalMs;
    if (critical || wounded || sustainedSuspension || noProgress) {
      const reasonCode = critical ? 'critical_health' : wounded ? 'wounded' : sustainedSuspension ? 'suspended' : 'no_progress';
      const reason = critical ? `Critical health: ${health}/20. This action is still active.`
        : wounded ? `Health is ${health}/20 while this action is still active.`
        : sustainedSuspension ? 'The action has remained suspended for at least 30 seconds.'
          : 'The current objective has shown no further measured progress for 30 seconds.';
      return handoff(result, actionId, `${reason}${survivalSummary(data.survival)}\n\n` +
        'If you need the action to stop, cancel it first with cancel_foreground_action for this ID. Waiting alone keeps it active.',
      { reasonCode, ...(critical && { healthCritical: true }) });
    }
  }

  if (data?.state === 'settled') {
    await onSettled?.(data);
    if (response_format === 'json' || !reviewForModel) return result;
    try {
      return await wait(0, 'markdown');
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
    }
  }
  return result;
}
