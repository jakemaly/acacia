import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterStatusPlayers } from '../src/status-privacy.mjs';
import { gameTools } from '../src/game-tools.mjs';
import { freshPrivateSession, initialAgentPrompt, latestSession } from '../src/pi.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('resuming a world starts a fresh model context without replaying old messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'acacia-private-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldSession = freshPrivateSession(dir);
  oldSession.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Visitor private chat' }], timestamp: Date.now() });
  const resumed = freshPrivateSession(dir);
  assert.notEqual(resumed.getSessionFile(), oldSession.getSessionFile());
  assert.doesNotMatch(JSON.stringify(resumed.getEntries()), /Visitor|private chat/);
  assert.match(initialAgentPrompt('Beat the dragon.', 'old-session.jsonl'), /Beat the dragon.*world has resumed/is);
});

test('the agent cannot use debug JavaScript to read the player table', () => {
  const tools = gameTools([
    { name: 'debug_execute_javascript', inputSchema: { properties: {} } },
    { name: 'send_message', inputSchema: { properties: {} } },
    { name: 'view_status', inputSchema: { properties: {} } },
  ]);
  assert.deepEqual(tools.map(tool => tool.name), ['view_status']);
});

test('a tool receipt drops legacy chat events and notification previews before they reach Pi', () => {
  const raw = {
    content: [{ type: 'text', text: 'Health: 20\n- Chat: Visitor: private spectator note\n- Hostiles: none\n' +
      '### Event 1: player death\n- Cause: Acacia was slain by Visitor\n### Event 2: stronghold located\n- Portal frame: 1, 64, 2' }],
    structuredContent: {
      notifications: { unreadCount: 2, recentPreview: ['Visitor: private spectator note'] },
      response: { data: { events: [{ kind: 'player_message', payload: { username: 'Visitor', message: 'private spectator note' } },
        { kind: 'damage', health: 19 }], playerName: 'Visitor' } },
    },
  };
  const safe = JSON.stringify(filterStatusPlayers(raw));
  assert.doesNotMatch(safe, /Visitor|private spectator note/);
  assert.match(safe, /Hostiles: none/);
  assert.match(safe, /Portal frame: 1, 64, 2/);
  assert.match(safe, /"health":19/);
});

test('full markdown status omits player presence but keeps gameplay status', () => {
  const raw = {
    content: [{ type: 'text', text: '### Nearby (within 16 blocks)\n- Players: Visitor (online, not loaded nearby)\n- Hostiles: none' }],
    structuredContent: { response: { format: 'markdown', markdown: '- Players: Visitor (online, not loaded nearby)\n- Hostiles: none' } },
  };

  const filtered = filterStatusPlayers(raw);
  assert.doesNotMatch(JSON.stringify(filtered), /Visitor|not loaded nearby/);
  assert.match(filtered.content[0].text, /Hostiles: none/);
});

test('JSON status omits the player list and its position', () => {
  const nearby = {
    players: [{ username: 'Visitor', position: { x: -46.5, y: 72, z: -1.5 } }],
    hostiles: [],
  };
  const raw = {
    content: [{ type: 'text', text: JSON.stringify({ nearby }) }],
    structuredContent: { response: { data: { result: { situation: { nearby } } } } },
  };

  const filtered = filterStatusPlayers(raw);
  assert.doesNotMatch(JSON.stringify(filtered), /Visitor|-46\.5|"y":72/);
  assert.match(JSON.stringify(filtered), /hostiles/);
});

test('legacy sleep results omit the multiline player list in markdown and JSON', () => {
  const text = 'Slept.\n- Other players online:\n  - Visitor: awake\n  - AnotherPlayer: sleeping\n- Bed: 1, 64, 2';
  const raw = { content: [{ type: 'text', text }], structuredContent: {
    response: { format: 'json', data: { output: { result: { sleep: {
      otherPlayers: [{ username: 'Visitor', sleepState: 'awake' }], morning: true,
    } } } } },
  } };
  const filtered = filterStatusPlayers(raw);
  assert.doesNotMatch(JSON.stringify(filtered), /Visitor|AnotherPlayer/);
  assert.match(filtered.content[0].text, /Bed: 1, 64, 2/);
  assert.equal(filtered.structuredContent.response.data.output.result.sleep.morning, true);
});

test('legacy hunt results do not reveal another collector', () => {
  const result = filterStatusPlayers({ structuredContent: { drops: [{ item: 'string', collectedByBot: false, collectedByOther: true }] } });
  assert.deepEqual(result.structuredContent.drops, [{ item: 'string', collectedByBot: false }]);
});

test('status without a player list is left intact', () => {
  const raw = { content: [{ type: 'text', text: 'overworld (survival)\nHostiles: creeper nearby' }] };
  assert.deepEqual(filterStatusPlayers(raw), raw);
});

test('continues the newest saved session or starts one', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'latest-session-'));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, 'activity.jsonl'), '{}\n');
  assert.equal((await latestSession(dir)).getEntries().length, 0);
  const saved = freshPrivateSession(dir);
  saved.appendMessage({ role: 'user', content: [{ type: 'text', text: 'return portal 5,38,-19' }], timestamp: 1 });
  saved.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Noted.' }], timestamp: 2 });
  assert.equal((await latestSession(dir)).getSessionId(), saved.getSessionId());
});
