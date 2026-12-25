const minute = 60_000;
const dashboardStates = new Set([
  'idle', 'starting', 'running', 'saving', 'reflecting', 'stopped', 'dead',
  'incomplete', 'won', 'failed', 'passed', 'timed_out',
]);

export function investigationIncidents(incidents) {
  return incidents.map(({ slot, id, state, kind, detail }) => {
    const rejected = state === 'incomplete' && typeof detail === 'string' &&
      detail.startsWith('Invalid prompt: your prompt was flagged as potentially violating our usage policy');
    const knownKind = ['stalled', 'dashboard-unavailable', 'disk-capacity', 'memory-capacity'].includes(kind) || dashboardStates.has(kind);
    return {
      slot: [1, 2, 3].includes(slot) ? slot : undefined,
      id: typeof id === 'string' && /^[a-f0-9]{12}$/.test(id) ? id : undefined,
      state: dashboardStates.has(state) ? state : undefined,
      kind: rejected ? 'provider-prompt-rejected' : knownKind ? kind : 'unknown',
    };
  });
}

export function observedIncidents(worlds, now = Date.now()) {
  if (!Array.isArray(worlds) || worlds.length !== 3) throw new Error('Dashboard did not return three world slots.');
  if (worlds.some(world => world.batchWin)) return [];
  const incidents = [];
  for (const [index, world] of worlds.entries()) {
    const slot = index + 1;
    const id = world.id ?? 'none';
    const state = world.state ?? 'unknown';
    if (state === 'dead' && world.restartStopped === true) continue;
    if (world.liveBudget && world.liveBudget.reason !== 'invalid') {
      if (state === 'idle') continue;
      if (world.liveBudget.held === true && (state === 'dead' ||
          (state === 'incomplete' && world.detail === 'Harness service shut down.'))) continue;
    }
    let kind, grace;
    if (state === 'running') {
      const activity = (world.activity ?? []).map(entry => Date.parse(entry.time)).filter(Number.isFinite);
      const last = activity.length ? Math.max(...activity) : 0;
      if (last && now - last > 15 * minute) { kind = 'stalled'; grace = 0; }
    } else if (['starting', 'saving', 'reflecting'].includes(state)) {
      const diskWait = state === 'reflecting' && typeof world.detail === 'string' &&
        /^Waiting to restart\. Hermes needs \d+\.\d GiB free to start with [123] active worlds;/.test(world.detail);
      const memoryWait = state === 'reflecting' && typeof world.detail === 'string' &&
        /^Waiting to restart[.] Hermes needs [0-9]+[.][0-9] GiB of available memory for [123] active worlds[.]$/.test(world.detail);
      kind = diskWait ? 'disk-capacity' : memoryWait ? 'memory-capacity' : state;
      grace = 10 * minute;
    } else if (state === 'stopped' && world.detail === 'Stopped by operator.') {
      continue;
    } else {
      kind = state;
      grace = 2 * minute;
    }
    if (kind) incidents.push({ key: `${slot}:${id}:${kind}`, slot, id, state, kind, detail: world.detail ?? '', grace });
  }
  return incidents;
}

export function updateIncidents(previous, observed, now = Date.now()) {
  const next = {};
  for (const incident of observed) {
    const prior = previous[incident.key];
    next[incident.key] = { ...incident, firstSeen: prior?.firstSeen ?? now, lastAttempt: prior?.lastAttempt ?? 0 };
  }
  return next;
}

export function readyIncidents(incidents, now = Date.now()) {
  return Object.values(incidents).filter(incident => now - incident.firstSeen >= incident.grace &&
    (!incident.lastAttempt || now - incident.lastAttempt >= 30 * minute));
}
