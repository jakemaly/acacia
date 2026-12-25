const foregroundMetadata = ['submission_id', 'wait_timeout_ms', 'execution_timeout_ms', 'response_format'];
const asyncDescription = ' Submits foreground work asynchronously.';

export function hostileWithdrawalHint(response, { hasPolicy, objectiveHarness } = {}) {
  const data = response?.data;
  if (!hasPolicy || data?.state !== 'refused' || data.code !== 'ACTION_BUSY' || data.activeActionId != null ||
      data.error !== 'No new action started; body owner: hostile_reflex. Wait for physical ownership to become available.') return;
  const policy = objectiveHarness
    ? 'discover_skill for set_survival_policy, then use_skill'
    : 'set_survival_policy';
  return 'If trying to withdraw, use view_status with response_format=json to read live threats and get expected_revision ' +
    `from response.data.survivalPolicy.revision. You can use ${policy} to set combat.engagement to defend_only ` +
    'and combat.retreat to true for combat-controlled withdrawal. Keep existing shield, melee, and bow permissions. ' +
    'Check status for separation and available movement before resuming your route.';
}

function variant(tool, name, description, { omit, require = [], defaults, operations }) {
  const properties = { ...tool.inputSchema.properties };
  for (const key of omit) delete properties[key];
  if (operations) {
    const { default: _default, ...operation } = properties.operation;
    properties.operation = { ...operation, enum: operations };
  }
  return {
    ...tool, name, description, target: tool.name, defaults,
    inputSchema: {
      ...tool.inputSchema, properties,
      required: [...new Set([...(tool.inputSchema.required ?? []).filter(key => !omit.includes(key)), ...require])],
    },
  };
}

export function gameTools(catalogue) {
  return catalogue.filter(tool => !tool.name.startsWith('debug_') && tool.name !== 'send_message').map(tool => {
    const schema = tool.inputSchema;
    if (!schema.required?.includes('submission_id') || !schema.properties?.wait_timeout_ms) return tool;
    const properties = { ...schema.properties };
    const executionLimit = properties.execution_timeout_ms?.maximum;
    for (const key of foregroundMetadata) delete properties[key];
    return {
      ...tool, foreground: true, executionLimit,
      description: tool.description?.split(asyncDescription)[0],
      inputSchema: { ...schema, properties, required: schema.required.filter(key => !foregroundMetadata.includes(key)) },
    };
  }).flatMap(gameVariants);
}

function gameVariants(tool) {
  if (tool.name === 'collect_block' && tool.inputSchema.properties?.x) return [
    variant(tool, 'collect_block',
      'Gather item drops from matching blocks. Give the block name and how many drops you need (up to 32). To count only a specific product, set item_name, for example flint from gravel. The bot selects reachable targets, equips a tool, mines, and picks up the drops.',
      { omit: ['x', 'y', 'z'], require: ['count'] }),
    variant(tool, 'collect_exact_block',
      'Mine and collect one specific block at these exact coordinates, such as a workstation or an obstruction.',
      { omit: ['count'], require: ['x', 'y', 'z'] }),
  ];
  if (tool.name === 'build_structure') return [
    variant(tool, 'build_structure',
      'Build or excavate a list of absolute block cells. An air cell is a dig target.',
      { omit: ['portal_frame'], require: ['blocks'] }),
    variant(tool, 'build_portal_frame',
      'Build a new unlit Nether portal frame, including clearing its six interior cells.',
      { omit: ['blocks'], require: ['portal_frame'] }),
  ];
  if (tool.name === 'use_container') return [
    variant(tool, 'inspect_container',
      'Inspect the contents of a chest at these block coordinates.',
      { omit: ['operation', 'items', 'item_order'], defaults: { operation: 'inspect' } }),
    variant(tool, 'use_container',
      'Deposit or withdraw a batch of items at the container block coordinates.',
      { omit: ['item_order'], require: ['operation', 'items'], operations: ['deposit', 'withdraw'] }),
    variant(tool, 'organize_container',
      'Compact a chest and sort it by item_order. List every distinct item exactly once.',
      { omit: ['operation', 'items'], require: ['item_order'], defaults: { operation: 'organize' } }),
  ];
  if (tool.name === 'raw_action' && tool.inputSchema.properties?.operation) {
    const modes = [
      ['raw_look_at', 'look', ['x', 'y', 'z'], ['x', 'y', 'z'], 'Look toward a point.'],
      ['raw_look_angles', 'look', ['yaw', 'pitch'], ['yaw', 'pitch'], 'Look using yaw and pitch in radians.'],
      ['raw_dig', 'dig', ['x', 'y', 'z'], ['x', 'y', 'z'], 'Attempt to dig one reachable block.'],
      ['raw_place', 'place', ['block_name', 'x', 'y', 'z', 'face'], ['block_name', 'x', 'y', 'z', 'face'], 'Attempt to place one block against a reachable face.'],
      ['raw_swing', 'swing', ['entity_id'], [], 'Swing once, optionally at an entity.'],
      ['raw_use_item', 'use_item', ['hand'], [], 'Use the held item once.'],
      ['raw_control', 'control', ['state', 'ticks'], ['state', 'ticks'], 'Hold one movement control for at most 40 ticks.'],
    ];
    const actionFields = ['operation', 'x', 'y', 'z', 'yaw', 'pitch', 'block_name', 'face', 'entity_id', 'hand', 'state', 'ticks'];
    return modes.map(([name, operation, fields, required, description]) => variant(tool, name,
      `${description} Emergency use only: bypasses ordinary route and terrain planning.`,
      { omit: actionFields.filter(field => !fields.includes(field)), require: required, defaults: { operation } }));
  }
  if (tool.name === 'smelt_item' && tool.inputSchema.properties?.temporary_workstation) return [
    variant(tool, 'smelt_item', 'Smelt a batch in a carried furnace. The bot places and recovers the furnace.',
      { omit: ['temporary_workstation', 'x', 'y', 'z'], defaults: { temporary_workstation: true } }),
    variant(tool, 'smelt_at_furnace', 'Smelt a batch at an existing furnace at these coordinates.',
      { omit: ['temporary_workstation'], require: ['x', 'y', 'z'], defaults: { temporary_workstation: false } }),
  ];
  if (tool.name === 'view_status') return [{
    ...tool,
    description: 'Get compact live status: position, vitals, active action, equipment, inventory counts, and nearby threats. Request detail=full for slot details, loaded mobs and drops, or other full diagnostics.',
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
      detail: { type: 'string', enum: ['compact', 'full'] },
    } },
  }];
  if (tool.name === 'view_blocks') return [{
    ...tool,
    description: 'Read loaded blocks without moving. Use cells for exact coordinates, find for a short list of nearest matching blocks, or box when you need a terrain cross-section. Set find.limit to request more matches.',
  }];
  return [tool];
}

export function gameArguments(tool, args) {
  if (tool.target) return { ...args, ...tool.defaults };
  if (tool.name === 'view_blocks' && args.find && args.find.limit === undefined) {
    return { ...args, find: { ...args.find, limit: 4 } };
  }
  if (tool.name !== 'view_status') return args;
  const { detail, ...input } = args;
  return detail !== 'full' && input.response_format !== 'json' ? { ...input, response_format: 'json' } : input;
}

export function statusContent(payload, { brief = false } = {}) {
  const snapshot = payload?.response?.data?.result;
  if (snapshot?.status !== 'succeeded' || !snapshot.situation) return;
  const { dimension, gameMode, position, vitals, inventory, mobility, nearby, activity, clock, observedAt, endFight } = snapshot.situation;
  const at = point => [point.x, point.y, point.z].map(value => Math.round(value * 100) / 100).join(', ');
  const counts = new Map();
  for (const { name, location, count } of inventory.stacks) {
    if (location === 'main' || location === 'hotbar') counts.set(name, (counts.get(name) ?? 0) + count);
  }
  const gear = inventory.stacks.filter(stack => stack.held || !['main', 'hotbar'].includes(stack.location))
    .map(stack => `${stack.held ? 'hand' : stack.location} ${stack.name}${stack.durability
      ? ` (${stack.durability.remaining}/${stack.durability.maximum})` : ''}`);
  const { active, awaitingResult, storageError } = payload.foreground ?? {};
  const action = active ?? awaitingResult;
  const threats = nearby.hostiles.slice(0, brief ? 4 : undefined)
    .map(threat => `${threat.name} ${threat.distance} blocks at ${at(threat.position)}`);
  const lines = [
    `${dimension} (${gameMode}) at ${at(position)} · ${observedAt}`,
    `Health ${vitals.health}/20 · Hunger ${vitals.food}/20 · Saturation ${vitals.saturation} · Air ${vitals.airSupplyTicks ?? 'unknown'} ticks`,
    `Ground ${position.onGround} · Water ${position.inWater} · Lava ${position.inLava ?? 'unknown'} · Burning ${vitals.burning ?? 'unknown'}`,
    clock.phase ? `${clock.phase}, changes in ${clock.ticksUntilChange} ticks` : null,
    `Action: ${activity.owner}${action ? ` · ${action.action} ${action.actionId}${awaitingResult ? ' · result ready' : ''}`
      : activity.activeAction ? ` · ${activity.activeAction.action}` : ''}`,
    storageError ? `Action storage error: ${storageError}` : null,
    `Hostiles within ${nearby.rangeBlocks} blocks: ${threats.join('; ') || 'none observed'}`,
    `Scaffold: ${mobility.scaffold.item ?? 'none'} × ${mobility.scaffold.blocks} · Free slots ${inventory.freeSlots}`,
    `Equipped: ${gear.join(', ') || 'none'}`,
    `Carried: ${[...counts].map(([name, count]) => `${name} × ${count}`).join(', ') || 'nothing'}`,
    !brief && dimension === 'the_end' ? `Loaded End fight: ${JSON.stringify(endFight)}` : null,
  ];
  return [{ type: 'text', text: lines.filter(Boolean).join('\n') }];
}
