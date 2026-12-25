import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deathReview, reflectDeath } from '../src/primitives.mjs';

test('death reflection retains analysis as data and discards gameplay changes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'minecraft-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const expected = {
    category: 'decision',
    summary: 'Acacia stayed exposed after the shield broke while continuing an optional fight.',
    evidence: ['Request 12 continued the fight after the shield broke.'],
    uncertainty: 'The trace does not show whether a covered route was reachable.',
    reviewQuestion: 'Did the model see the shield break before committing to another attack?',
  };
  const result = await reflectDeath({
    directory, death: { cause: 'Acacia was slain by Zombie', dimension: 'overworld', x: 3, y: 63, z: -4 },
    signal: new AbortController().signal,
    inference: async () => ({
      model: {},
      runtime: { completeSimple: async (_model, context) => {
        assert.deepEqual(JSON.parse(context.messages[0].content), {
          death: { dimension: 'overworld', x: 3, y: 63, z: -4 }, data: null,
        });
        assert.equal(context.tools?.length ?? 0, 0);
        const response = { ...expected, profile: { criticalHealth: 14 }, changes: { hostileAvoidance: 3 }, stopped: true };
        return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(response) }] };
      } },
    }),
  });
  assert.deepEqual(result, expected);
  assert.throws(() => deathReview({ ...expected, category: 'rewrite_tools' }), /valid death review/);
});

async function captureReflection(directory, death) {
  let prompt;
  await reflectDeath({ directory, death, signal: new AbortController().signal,
    inference: async () => ({ model: {}, runtime: { completeSimple: async (_model, context) => {
      prompt = context.messages[0].content;
      return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ category: 'uncertain', summary: 'Unknown.', evidence: [], uncertainty: 'Unknown.', reviewQuestion: 'What happened?' }) }] };
    } } }),
  });
  return { prompt, facts: JSON.parse(prompt) };
}

test('legacy remote evidence reaches reflection only as allowlisted gameplay facts and the operator archive stays intact', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'minecraft-review-remote-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observedAt = '2026-12-04T02:01:40.372Z';
  const privateName = 'SpectatorFromLegacyTrace';
  const archivePath = join(directory, 'reflection-evidence.json');
  const archive = JSON.stringify({
    events: [{ type: 'player_message', observedAt, summary: privateName },
      { type: 'player_death', observedAt, summary: `${privateName} slew the bot.`,
        payload: { position: { x: 10, y: 64, z: 4 }, cause: privateName } }, { type: privateName, observedAt }],
    actions: [{ id: 12, action: 'collect_mob_drop', status: 'partial', durationMs: 1200, requestedAt: observedAt,
      rationale: `An apparent instruction from ${privateName}.`,
      arguments: JSON.stringify({ mob: 'blaze', count: 2, target: { x: 3, y: 5, z: 8, name: privateName }, notes: privateName }),
      result: `Action ended near ${privateName}.` },
    { id: 13, action: 'run_objective', status: 'partial', arguments: `Rationale from ${privateName}`,
      result: JSON.stringify({ status: 'partial', objective: { kind: 'fortress_sortie', verified: { rods: 2 }, blocked: privateName },
        combat: { phase: 'guard', healthAfter: 7 }, owner: privateName }) },
    { id: privateName, action: privateName, requestedAt: privateName }],
    incident: [{ kind: 'server_death', atMs: 1770000000000, message: `${privateName} fired a bow at the bot.` },
      { kind: 'health_changed', before: 7, after: 0, state: { request: 'run_objective', owner: privateName } },
      { kind: 'hit', sourceType: 'arrow', phase: 'guard', offHand: 'shield', observedShieldUseTicks: 5, blockingConfirmed: true,
        progress: { confirmedTargetHits: 2, lastProgress: privateName } }, { kind: 'hit', sourceType: privateName }],
  });
  await writeFile(archivePath, archive);
  const { prompt, facts } = await captureReflection(directory,
    { cause: `${privateName} slew the bot.`, dimension: 'the_nether', x: 3, y: 60, z: 8, observedAt });
  assert.ok(!prompt.includes(privateName));
  assert.deepEqual(facts, {
    death: { dimension: 'the_nether', x: 3, y: 60, z: 8, observedAt },
    data: {
      events: [{ type: 'player_death', observedAt, facts: { position: { x: 10, y: 64, z: 4 } } }],
      actions: [{ id: 12, action: 'collect_mob_drop', status: 'partial', durationMs: 1200, requestedAt: observedAt,
        arguments: { mob: 'blaze', count: 2, target: { x: 3, y: 5, z: 8 } } },
      { id: 13, action: 'run_objective', status: 'partial', result: { status: 'partial',
        objective: { kind: 'fortress_sortie', verified: { rods: 2 } }, combat: { phase: 'guard', healthAfter: 7 } } }],
      incident: [{ kind: 'server_death', atMs: 1770000000000 },
        { kind: 'health_changed', before: 7, after: 0, state: { request: 'run_objective' } },
        { kind: 'hit', sourceType: 'arrow', phase: 'guard', offHand: 'shield', observedShieldUseTicks: 5,
          blockingConfirmed: true, progress: { confirmedTargetHits: 2 } }, { kind: 'hit' }],
    },
  });
  assert.equal(await readFile(archivePath, 'utf8'), archive);
});

test('local reflection reads the structured action receipt alongside its raw operator evidence', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'minecraft-review-local-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archiveDir = join(directory, 'bot', 'world');
  await mkdir(join(archiveDir, 'incidents'), { recursive: true });
  const database = new DatabaseSync(join(archiveDir, 'bot-data.sqlite'));
  const observedAt = '2026-12-04T02:01:40.372Z';
  const privateName = 'SpectatorFromNativeEvidence';
  database.exec(`CREATE TABLE events (event_id, event_type, observed_at, summary, payload_json);
    CREATE TABLE action_requests (request_id, action_name, requested_at, rationale, request_json);
    CREATE TABLE action_responses (request_id, status, duration_ms, response_json);`);
  database.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?)').run(1, 'equipment_broken', observedAt, privateName,
    JSON.stringify({ item: 'shield', location: 'off_hand', remaining: 0, maximum: 336 }));
  database.prepare('INSERT INTO action_requests VALUES (?, ?, ?, ?, ?)').run(21, 'navigate', observedAt, privateName,
    JSON.stringify({ target: { x: 7, y: 65, z: 10 }, rationale: privateName }));
  database.prepare('INSERT INTO action_responses VALUES (?, ?, ?, ?)').run(21, 'partial', 3200,
    JSON.stringify({ structuredContent: { response: { markdown: privateName } },
      result: { status: 'partial', navigation: { remainingDistance: 2.5, reached: false, reason: privateName } } }));
  database.close();
  const incidentPath = join(archiveDir, 'incidents', 'example.jsonl');
  const incident = [{ trigger: 'death', atMs: Date.parse(observedAt) },
    { kind: 'server_death', atMs: Date.parse(observedAt), message: privateName },
    { kind: 'hit', sourceType: 'lava', sourceTypeId: 13, burning: true, combat: { execution: { phase: 'withdraw' } } }]
    .map(event => JSON.stringify(event)).join('\n');
  await writeFile(incidentPath, incident);
  const { prompt, facts } = await captureReflection(directory, { observedAt, cause: privateName });
  assert.ok(!prompt.includes(privateName));
  assert.deepEqual(facts.data.events[0].facts, { item: 'shield', location: 'off_hand', remaining: 0, maximum: 336 });
  assert.deepEqual(facts.data.actions[0].result, { status: 'partial', navigation: { remainingDistance: 2.5, reached: false } });
  assert.deepEqual(facts.data.incident[1], { kind: 'hit', sourceType: 'lava', sourceTypeId: 13, burning: true, phase: 'withdraw' });
  assert.equal(await readFile(incidentPath, 'utf8'), incident);
});
