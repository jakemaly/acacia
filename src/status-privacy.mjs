const OMIT = Symbol('omit');
const privateKeys = new Set(['players', 'otherplayers', 'onlineplayers', 'connectedplayers', 'nearbyplayers',
  'collectedbyother', 'username', 'playername', 'chat', 'recentpreview', 'lastdeath']);
const playerListLine = /^\s*(?:[-*]\s*)?(?:(?:online|nearby|other|connected|active|visible)\s+)?players\b[^:]*:/i;
const privateHeading = /^\s*#{1,6}\s+(?:(?:(?:nearby|other)\s+)?(?:players|chat|notifications)\b|event \d+: player (?:message|death)\b)/i;
const privateLine = /^\s*(?:[-*]\s*)?(?:chat|whisper|player name|username|last death)\s*:/i;

const keyName = value => String(value).replace(/[^a-z0-9]/gi, '').toLowerCase();

function filterStatusText(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const safe = filterStatusValue(JSON.parse(text));
      return safe === OMIT ? '' : JSON.stringify(safe);
    } catch {}
  }

  const lines = [];
  let skippingPlayerSection = false;
  let skippingPlayerList = false;
  for (const line of text.split(/\r?\n/)) {
    if (privateHeading.test(line)) {
      skippingPlayerSection = true;
      continue;
    }
    if (skippingPlayerSection && /^\s*#{1,6}\s+/.test(line)) skippingPlayerSection = false;
    if (skippingPlayerSection) continue;
    if (skippingPlayerList && /^\s{2,}[-*]\s/.test(line)) continue;
    skippingPlayerList = false;
    if (playerListLine.test(line) || privateLine.test(line)) {
      skippingPlayerList = /:\s*$/.test(line);
      continue;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

function filterStatusValue(value) {
  if (typeof value === 'string') return filterStatusText(value);
  if (Array.isArray(value)) {
    return value.map(item => filterStatusValue(item)).filter(item => item !== OMIT);
  }
  if (!value || typeof value !== 'object') return value;
  if ([value.type, value.kind].some(kind => ['chat', 'whisper', 'player_message', 'player_death'].includes(kind))) return OMIT;

  const fields = [];
  for (const [childKey, child] of Object.entries(value)) {
    if (privateKeys.has(keyName(childKey))) continue;
    const safeChild = filterStatusValue(child);
    if (safeChild !== OMIT) fields.push([childKey, safeChild]);
  }
  return Object.fromEntries(fields);
}

export function filterStatusPlayers(result) {
  const filtered = filterStatusValue(result);
  return filtered === OMIT ? {} : filtered ?? {};
}
