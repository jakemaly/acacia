const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const isNumber = value => Number.isFinite(value);
const when = value => new Date(value).toLocaleTimeString();
const title = value => value ? value[0].toUpperCase() + value.slice(1) : '';
const modelLabel = value => {
  const match = String(value ?? '').match(/^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/i);
  return match ? `GPT-${match[1]} ${title(match[2])}` : String(value ?? '');
};
const toolLabel = value => (value ?? 'tool').replace(/^mcp__minecraft__/, '').replaceAll('_', ' ');
const timeline = $('timeline');
let run = {};
let messages = [];
let signature = '';

function setAgent(mode, label) {
  const card = $('agent-card');
  const image = $('steve');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const imageMode = reducedMotion && mode === 'walking' ? 'idle' : mode;
  const source = {
    thinking: 'https://skinrender.dev/render/steve/body?size=384&pose=think',
    walking: 'https://skinrender.dev/render/steve/body?pose=walk&format=apng',
    acting: 'https://skinrender.dev/render/steve/body?size=384',
    idle: 'https://skinrender.dev/render/steve/body?size=384',
  }[imageMode] || 'https://skinrender.dev/render/steve/body?size=384';
  card.dataset.mode = reducedMotion && mode === 'walking' ? 'acting' : mode;
  $('activity-line').hidden = mode === 'idle';
  if (image.dataset.source !== source) { image.src = source; image.dataset.source = source; }
  image.alt = `Steve ${imageMode === 'thinking' ? 'thinking' : imageMode === 'walking' ? 'walking' : 'standing'}`;
  $('activity').textContent = label;
}

function latestToolCall() {
  const calls = messages.flatMap(message => message.calls ?? []);
  const latest = run.activity?.findLast(event => event.type === 'tool_execution_start');
  return (latest && calls.find(call => call.id === latest.id)) ?? calls.at(-1);
}

function actionAsset(call) {
  if (!call) return;
  const name = call.name.replace(/^mcp__minecraft__/, '');
  const args = call.args ?? {};
  const requested = Array.isArray(args.items) ? args.items.find(item => item?.item_name)?.item_name
    : typeof args.items === 'string' ? args.items : undefined;
  const pick = (...values) => values.find(value => typeof value === 'string' && value.trim());
  let asset;
  if (name === 'collect_block' || name === 'collect_exact_block') {
    asset = { name: pick(args.block_name, args.block, args.block_type), kind: 'blocks' };
  }
  else if (name === 'collect_mob_drop') asset = { name: args.drop_name, kind: 'items' };
  else if (name === 'craft_item' || name === 'use_container') asset = { name: requested, kind: 'items' };
  else if (name === 'smelt_item' || name === 'smelt_at_furnace') asset = { name: args.item_name, kind: 'items' };
  else if (name === 'equip') asset = { name: pick(args.item_name, args.item), kind: 'items' };
  else if (name === 'pick_up_items') asset = { name: args.item, kind: 'items' };
  else if (name === 'ensure_items') asset = { name: pick(args.item_name, requested), kind: 'items' };
  else if (name === 'use_bucket') {
    asset = { name: args.action === 'fill' ? `${args.liquid}_bucket` : 'bucket', kind: 'items' };
  }
  else if (name === 'place_block') asset = { name: pick(args.block_name, args.block), kind: 'blocks' };
  const id = String(asset?.name ?? '').replace(/^minecraft:/, '').replace(/[^a-zA-Z0-9_]/g, '');
  return id ? { id, kind: asset.kind } : undefined;
}

const ASSET_ROOT = 'https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data/1.21.4';
const BED_COLORS = {
  white: '#e9ecec', light_gray: '#9d9d97', gray: '#474f52', black: '#1d1d21',
  brown: '#835432', red: '#b02e26', orange: '#f9801d', yellow: '#fed83d',
  lime: '#80c71f', green: '#5e7c16', cyan: '#169c9c', light_blue: '#3ab3da',
  blue: '#3c44aa', purple: '#8932b8', magenta: '#c74ebd', pink: '#f38baa',
};
const ITEM_ICON_OVERRIDES = {
  crafting_table: 'blocks/crafting_table_front.png',
  furnace: 'blocks/furnace_front.png',
  smoker: 'blocks/smoker_front.png',
  blast_furnace: 'blocks/blast_furnace_front.png',
  basalt: 'blocks/basalt_side.png',
  polished_basalt: 'blocks/polished_basalt_side.png',
  nether_brick_fence: 'blocks/nether_bricks.png',
  grass_block: 'blocks/grass_block_side.png',
  podzol: 'blocks/podzol_side.png',
  mycelium: 'blocks/mycelium_side.png',
  hay_block: 'blocks/hay_block_side.png',
  tnt: 'blocks/tnt_side.png',
  bone_block: 'blocks/bone_block_side.png',
  quartz_block: 'blocks/quartz_block_side.png',
  pumpkin: 'blocks/pumpkin_side.png',
  melon: 'blocks/melon_side.png',
  cactus: 'blocks/cactus_side.png',
  magma_block: 'blocks/magma.png',
  enchanting_table: 'blocks/enchanting_table_top.png',
  anvil: 'blocks/anvil_top.png',
  barrel: 'blocks/barrel_side.png',
  crossbow: 'items/crossbow_standby.png',
  compass: 'items/compass_16.png',
  clock: 'items/clock_00.png',
  snow_block: 'blocks/snow.png',
  dried_kelp_block: 'blocks/dried_kelp_side.png',
  crimson_nylium: 'blocks/crimson_nylium_side.png',
  warped_nylium: 'blocks/warped_nylium_side.png',
};

function pixelSvgDataUri(svgBody) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">${svgBody}</svg>`,
  )}`;
}

function itemIconSrc(name) {
  if (name === 'shield') {
    return pixelSvgDataUri(
      '<rect x="3" y="1" width="10" height="14" fill="#6b7280"/>'
      + '<rect x="4" y="2" width="8" height="12" fill="#9c7a4c"/>'
      + '<rect x="5" y="3" width="6" height="10" fill="#b8945f"/>'
      + '<rect x="3" y="1" width="10" height="1" fill="#cbd5e1"/>'
      + '<rect x="7" y="5" width="2" height="6" fill="#7c5e36"/>',
    );
  }
  if (name.endsWith('_bed')) {
    const color = BED_COLORS[name.slice(0, -4)] ?? '#b02e26';
    return pixelSvgDataUri(
      `<rect x="1" y="7" width="14" height="5" fill="${color}"/>`
      + '<rect x="1" y="6" width="5" height="3" fill="#f5f5f4"/>'
      + '<rect x="1" y="12" width="14" height="2" fill="#8b5a2b"/>'
      + '<rect x="1" y="12" width="2" height="3" fill="#6d4320"/>'
      + '<rect x="13" y="12" width="2" height="3" fill="#6d4320"/>',
    );
  }
  if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest') {
    const body = name === 'ender_chest' ? '#1f3b3a' : '#a87439';
    const trim = name === 'ender_chest' ? '#0f1f21' : '#6e491f';
    const latch = name === 'ender_chest' ? '#d4af37' : '#d6d3d1';
    return pixelSvgDataUri(
      `<rect x="2" y="2" width="12" height="12" fill="${trim}"/>`
      + `<rect x="3" y="3" width="10" height="10" fill="${body}"/>`
      + `<rect x="2" y="6" width="12" height="1" fill="${trim}"/>`
      + `<rect x="7" y="5" width="2" height="3" fill="${latch}"/>`,
    );
  }
  if (ITEM_ICON_OVERRIDES[name]) return `${ASSET_ROOT}/${ITEM_ICON_OVERRIDES[name]}`;
  return `${ASSET_ROOT}/items/${name}.png`;
}

function attachIconFallback(image, name) {
  if (image.src.startsWith('data:')) return;
  const fallbacks = [
    `${ASSET_ROOT}/blocks/${name}.png`,
    `${ASSET_ROOT}/blocks/${name}_front.png`,
    `${ASSET_ROOT}/blocks/${name}_side.png`,
    `${ASSET_ROOT}/blocks/${name}_top.png`,
  ];
  let idx = 0;
  image.onerror = () => {
    if (idx < fallbacks.length) {
      image.src = fallbacks[idx++];
    } else {
      image.onerror = null;
      image.hidden = true;
    }
  };
}

function renderActionIcon(call) {
  const image = $('activity-icon');
  const asset = actionAsset(call);
  if (!asset) {
    image.hidden = true;
    image.dataset.asset = '';
    image.removeAttribute('src');
    image.onerror = null;
    return;
  }
  const assetKey = `${asset.kind}/${asset.id}`;
  if (image.dataset.asset === assetKey) return;
  image.dataset.asset = assetKey;
  image.alt = `${asset.id.replaceAll('_', ' ')} ${asset.kind === 'blocks' ? 'block' : 'item'}`;
  image.hidden = false;
  const primary = itemIconSrc(asset.id);
  image.src = primary;
  attachIconFallback(image, asset.id);
}

function renderDecision(rationale) {
  const panel = $('current-rationale');
  const objective = typeof rationale?.objective === 'string' ? rationale.objective.trim() : '';
  const observation = typeof rationale?.observation === 'string' ? rationale.observation.trim() : '';
  const raw = typeof rationale === 'string' ? rationale.trim()
    : typeof rationale?.text === 'string' ? rationale.text.trim() : '';
  const fields = raw.match(/^Objective:\s*([^\r\n]+)\r?\nObservation:\s*([^\r\n]+)/i);
  const value = objective && observation
    ? `Objective: ${objective}\nObservation: ${observation}`
    : fields?.[1]?.trim() && fields[2]?.trim()
      ? `Objective: ${fields[1].trim()}\nObservation: ${fields[2].trim()}`
      : raw.replace(/\s+Change(?: course)?(?: if)?:[\s\S]*$/i, '').trim();
  panel.hidden = !value;
  if (panel.textContent !== value) panel.textContent = value;
}

function renderMeter(container, value, sprite, empty) {
  const points = isNumber(value) ? Math.max(0, Math.min(20, Number(value))) : null;
  const signature = points === null ? 'unknown' : String(points);
  if (container.dataset.points === signature) return points;
  container.dataset.points = signature;
  container.innerHTML = Array.from({ length: 10 }, (_, index) => {
    const amount = points === null ? 0 : points / 2 - index;
    const image = points === null ? empty : amount >= 1 ? sprite('full') : amount > 0 ? sprite('half') : empty;
    return `<img class="${container.id === 'hearts' ? 'heart' : 'food'}" alt="" src="${image}">`;
  }).join('');
  return points;
}

function renderHealth() {
  const player = run.player ?? {};
  const health = renderMeter($('hearts'), player.health, (part) => `https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data/1.21.4/gui/sprites/hud/heart/${part}.png`, 'https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data/1.21.4/gui/sprites/hud/heart/container.png');
  const food = renderMeter($('foods'), player.food, (part) => `https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data/1.21.4/gui/sprites/hud/food_${part}.png`, 'https://raw.githubusercontent.com/PrismarineJS/minecraft-assets/master/data/1.21.4/gui/sprites/hud/food_empty.png');
  $('health-value').textContent = health === null ? '— / 20' : `${health} / 20`;
  $('food-value').textContent = food === null ? '— / 20' : `${food} / 20`;
  $('hearts').setAttribute('aria-label', health === null ? 'Health not yet observed' : `${health} health points`);
  $('foods').setAttribute('aria-label', food === null ? 'Hunger not yet observed' : `${food} hunger points`);
  renderInventory(player.inventory);
}

function renderInventory(items) {
  const list = $('inventory-items');
  const signature = items ? JSON.stringify(items) : 'unknown';
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  if (!items) {
    list.classList.remove('inventory-slot-layout');
    $('inventory-observed').textContent = 'Waiting for bot data';
    list.innerHTML = '<span class="inventory-empty">Direct inventory data is not available</span>';
    return;
  }
  $('inventory-observed').textContent = `${items.reduce((total, item) => total + item.count, 0)} items`;
  const stacks = items.filter((item) => item.name && item.count > 0);
  if (stacks.length && stacks.every((item) => Number.isInteger(item.slot))) {
    list.classList.add('inventory-slot-layout');
    const bySlot = new Map(stacks.map((item) => [item.slot, item]));
    const itemSlot = (slot, location) => {
      const item = bySlot.get(slot);
      if (!item) return `<span class="inventory-slot inventory-slot-empty" role="listitem" aria-label="Empty ${esc(location)}"></span>`;

      const name = String(item.name).replace(/^minecraft:/, '').replace(/[^a-zA-Z0-9_]/g, '');
      if (!name) return `<span class="inventory-slot inventory-slot-empty" role="listitem" aria-label="Empty ${esc(location)}"></span>`;
      const label = name.replaceAll('_', ' ');
      const durability = item.durability && Number.isFinite(item.durability.remaining) &&
        Number.isFinite(item.durability.maximum) && item.durability.maximum > 0
        ? {
            remaining: Math.max(0, Math.min(item.durability.maximum, item.durability.remaining)),
            maximum: item.durability.maximum,
          }
        : null;
      const durabilityPercent = durability ? Math.round((durability.remaining / durability.maximum) * 100) : 0;
      const titleText = `${label} ×${item.count} · ${location}${item.held ? ' · selected' : ''}${durability ? ` · ${Math.round(durability.remaining)}/${durability.maximum} durability` : ''}`;
      const durabilityBar = durability
        ? `<span class="inventory-durability" aria-hidden="true"><span style="width:${durabilityPercent}%;background:hsl(${Math.round(durabilityPercent * 1.2)} 100% 50%)"></span></span>`
        : '';
      const count = item.count > 1 ? `<span class="inventory-count">${esc(item.count)}</span>` : '';
      return `<span class="inventory-slot${item.held ? ' inventory-slot-held' : ''}" role="listitem" tabindex="0" aria-label="${esc(titleText)}" title="${esc(titleText)}"><img class="inventory-icon" alt="" loading="lazy" data-item-name="${esc(name)}" src="${esc(itemIconSrc(name))}">${count}${durabilityBar}</span>`;
    };
    const equipment = [
      [5, 'helmet'], [6, 'chest armor'], [7, 'leg armor'], [8, 'boots'], [45, 'off hand'],
    ];
    list.innerHTML = `<div class="inventory-equipment" role="list" aria-label="Equipment">${equipment.map(([slot, location]) => itemSlot(slot, location)).join('')}</div><div class="inventory-carried"><div class="inventory-grid" role="list" aria-label="Main inventory">${Array.from({ length: 27 }, (_, index) => itemSlot(index + 9, `inventory slot ${index + 1}`)).join('')}</div><div class="inventory-grid inventory-hotbar" role="list" aria-label="Hotbar">${Array.from({ length: 9 }, (_, index) => itemSlot(index + 36, `hotbar slot ${index + 1}`)).join('')}</div></div>`;
  } else {
    list.classList.remove('inventory-slot-layout');
    list.innerHTML = stacks.map((item) => {
      const name = String(item.name).replace(/^minecraft:/, '').replace(/[^a-zA-Z0-9_]/g, '');
      const label = name.replaceAll('_', ' ');
      return `<span class="inventory-item" role="listitem" aria-label="${esc(label)} × ${esc(item.count)}" title="${esc(label)} × ${esc(item.count)}"><img class="inventory-icon" alt="" loading="lazy" data-item-name="${esc(name)}" src="${esc(itemIconSrc(name))}"><span class="inventory-item-name">${esc(label)}</span><span class="inventory-count">×${esc(item.count)}</span></span>`;
    }).join('') || '<span class="inventory-empty">Empty</span>';
  }
  for (const image of list.querySelectorAll('img')) attachIconFallback(image, image.dataset.itemName ?? '');
}

function renderStatus() {
  $('difficulty').textContent = 'Hard (Hardcore)';
  $('world-seed').textContent = run.seed ?? '—';
  $('run-state').textContent = run.state === 'won' ? 'Dragon defeated' : title(run.state);
  $('run-state').classList.toggle('ready', run.state === 'running' || run.state === 'won');
  $('run-detail').textContent = run.detail ?? '';
  $('run-detail').hidden = !run.detail;
  if (run.model) $('model-picker').textContent = modelLabel(run.model);
  $('reasoning-value').textContent = title(run.thinkingLevel);
  const activity = run.activity ?? [];
  const pending = activity.findLast(event => event.type === 'tool_execution_start' &&
    !activity.some(other => other.type === 'tool_execution_end' && other.id === event.id));
  const progress = pending && activity.findLast(event => event.type === 'action_progress' && event.id === pending.id);
  const label = pending ? title(toolLabel(pending.tool)) : activity.at(-1)?.type === 'continuation' ? 'Continuing the run' : 'Thinking';
  const movement = isNumber(progress?.remainingDistance) ? `${Math.round(progress.remainingDistance)} blocks left` : '';
  const objectives = pending?.tool.endsWith('__ensure_items');
  const collection = isNumber(progress?.gained) && isNumber(progress?.requested)
    ? `${progress.gained}/${progress.requested} ${objectives ? 'ready' : 'collected'}` : '';
  const cooking = isNumber(progress?.furnaceOutput) && isNumber(progress?.requested) ? `${progress.furnaceOutput}/${progress.requested} cooked` : '';
  const construction = isNumber(progress?.correct) && isNumber(progress?.requested) ? `${progress.correct}/${progress.requested} blocks ready` : '';
  const detail = progress?.state === 'suspended' ? 'Recovering'
    : objectives && progress?.phase ? [title(toolLabel(progress.phase)), collection].filter(Boolean).join(' · ')
    : movement || collection || cooking || construction;
  setAgent(run.state === 'running' ? pending ? pending.tool.endsWith('__navigate') ? 'walking' : 'acting' : 'thinking' : 'idle',
    detail ? `${label} · ${detail}` : label);
  const latestCall = latestToolCall();
  const currentCall = run.state === 'running' ? latestCall : undefined;
  const currentEvent = currentCall && run.activity?.findLast(event =>
    event.type === 'tool_execution_start' && event.id === currentCall.id);
  renderDecision(currentEvent?.decision ?? run.decision ?? currentCall?.args?.rationale);
  renderActionIcon(currentCall);
  renderHealth();
}

function traceMarkup(entries, live = []) {
  const replies = new Map(entries.filter(message => message.role === 'toolResult').map(message => [message.toolCallId, message]));
  const finished = new Set(live.filter(event => event.type === 'tool_execution_end').map(event => event.id));
  const pending = live.filter(event => event.type === 'tool_execution_start' && !finished.has(event.id));
  const markup = [];
  const toolCard = (id, name, args, timestamp) => {
    const result = replies.get(id);
    const state = result ? result.isError ? 'Failed' : 'Finished'
      : pending.some(event => event.id === id) ? 'Running' : 'Awaiting result';
    return `<article class="trace-event trace-tool" data-key="${esc(id)}"><details>
      <summary>${esc(toolLabel(name))} · ${state}</summary>
      <pre class="trace-output ${result?.isError ? 'error-text' : ''}">${esc(args ? JSON.stringify(args, null, 2) + '\n\n' : '')}${esc(result?.text)}</pre></details>
      <div class="trace-meta"><span>${esc(when(timestamp))}</span><span>${result?.durationMs != null ? `${Math.round(result.durationMs)} ms` : ''}</span></div>
      </article>`;
  };
  const callIds = new Set(entries.flatMap(message => message.calls.map(call => call.id)));
  for (const message of entries) {
    if (message.role === 'toolResult') {
      if (!callIds.has(message.toolCallId)) markup.push(toolCard(message.toolCallId, message.toolName, null, message.timestamp));
      continue;
    }
    if (message.text || message.error) {
      markup.push(`<article class="trace-event message" data-key="${message.offset}">
        <div class="trace-meta"><span class="trace-kind">${message.role === 'user' ? 'Goal' : 'Assistant'}</span><span>${esc(when(message.timestamp))}</span></div>
        <p class="trace-text">${esc(message.text || message.error)}</p></article>`);
    }
    for (const call of message.calls) markup.push(toolCard(call.id, call.name, call.args, message.timestamp));
  }
  for (const event of pending) {
    if (!callIds.has(event.id) && !replies.has(event.id)) markup.push(toolCard(event.id, event.tool, null, event.time));
  }
  return markup.join('');
}

function renderConversation() {
  const markup = traceMarkup(messages, run.activity);
  if (markup !== signature) {
    signature = markup;
    $('trace-events').innerHTML = markup;
    $('trace-empty').hidden = Boolean(markup);
  }
  timeline.scrollTop = timeline.scrollHeight;
}

const read = async path => (await fetch(path)).json();

window.refresh = async () => {
  [run] = await read('/api/worlds');
  messages = (await read('/api/conversation')).messages;
  renderStatus();
  renderConversation();
};
window.refresh();
