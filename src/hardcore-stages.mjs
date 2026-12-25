import { createHash } from 'node:crypto';

export const hardcoreSharedPrompt = `You control Acacia in a live Minecraft Java Hardcore world. Complete the current assignment using Minecraft tools. Minecraft keeps advancing while you think.

YOU MUST CRAFT AND USE A SHIELD, AND KEEP A BACKUP SHIELD. YOU WILL DIE OTHERWISE.

Follow the current focus and verified deficits. Stop gathering when the carried target is met. Use a support action only to clear a concrete blocker, then return to the assignment. Choose one useful objective at a time. Prefer objective and batch tools when they fit. Use the latest receipt and live observations. Keep the action's handle while it is active. If you cancel it, retrieve its settled result before starting replacement work. After an unsuccessful attempt, inspect the blocker and change your approach.

Respond to threats and low food, then resume useful work as soon as you have a viable route. Keep hunger at 18 or higher when practical. Prefer land food and avoid hunting fish. Take useful opportunities nearby. The harness advances when Minecraft confirms the outcome. Before each tool call, give a short Objective line and a short Observation line.`;

const assignments = {
  establish: ['Get established',
    'Establish basic tools and a food supply. Finish alive in the Overworld with a usable stone-tier or better pickaxe and carried usable food. Choose nearby sources based on observed terrain and supplies. Looted equipment counts.'],
  nether_entry: ['Enter the Nether',
    'Prepare for Nether travel and enter an active portal. Use the supplied portal thresholds and deficits to decide what to gather. Favor armor, a diamond pickaxe, a bow, golden boots, and food. If reaching the default arrow count requires another scouting trip, use the supplied lower-supply option when equipped for it. Use or build a portal you can safely return through. After crossing, confirm the return opening before moving away.'],
  blaze_materials: ['Bring the blaze materials home',
    'Bring home enough blaze materials for the supplied powder budget. Choose a fortress approach and a viable way to fight for the missing drops. Establish a real return portal if it is unknown, or inspect the last observed one if needed. Once the budget is met, take a nearby sheltered pearl opportunity if available, then return alive to the Overworld. If you retreat early, follow a concrete route to resupply and finish the remaining work.'],
  end_kit: ['Pack for the End',
    'Pack the kit and Eye supply listed in the current observation. Use the materials, loot, mobs, and recipes you can actually reach. For pearls use the pearls objective with the carried pearlTarget and a full block you carry. It walks to shelter sites itself and uses one-drop mobile collection on steep slopes unless terrain_aware is false. Do not dig toward a moving Enderman. If the area is empty, change the search area. Make room for the beds, keep the required supplies with you, and verify the carried kit and Eyes when you finish.'],
  stronghold: ['Reach the End',
    'Find or confirm a real stronghold, activate its portal, and enter the End alive with your kit. If you are already in a portal room, inspect nearby blocks for a frame before throwing Eyes. Reuse verified bearings, a confirmed frame, or an observed route where available. Choose a safe approach through the actual terrain. Fill only missing sockets. If a supply check stops you, fix the actual shortage and resume from the confirmed route. Finish at server-positioned End arrival.'],
  dragon_bed: ['Kill the dragon',
    'Defeat the full-health Ender Dragon in one landing with beds. Use run_objective with objective kind dragon_fight and strategy one_cycle. Let it build a protected station at the native fountain and handle bed placement and blast timing. Leave crystals intact. Keep the action active while it waits for its landing window. If it settles blocked, use the receipt and current resources to repair a viable retry. Stay alive in the End for Java to verify the kill.'],
  dragon_recovery: ['Recover the dragon fight',
    'A bed one-cycle is blocked by observed resource losses. Defeat the dragon using the equipment, terrain, and safe openings you can verify. Use the conventional dragon objective when no viable bed attempt remains. Deal with immediate danger and stay alive in the End while Java verifies the kill.'],
};

export const hardcoreStagePrompt = stage => assignments[stage]?.[1];
export const stagePromptDigest = createHash('sha256').update(JSON.stringify([hardcoreSharedPrompt, assignments])).digest('hex');

const maxObservationAge = 15_000;
const maxWaypointAge = 90_000;
const initialEyeTarget = 15;
const initialPowderTarget = 16;
const portalSocketCount = 12;
const fightBedMinimum = 8;
const dimensions = new Set(['overworld', 'the_nether', 'the_end']);
const startingPickaxes = new Set(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']);

export function hardcoreSituation(payload) {
  const result = payload?.response?.data?.result ?? payload?.response?.data?.output?.result;
  return result?.status === 'succeeded' ? result.situation : undefined;
}

function dimension(name) {
  const value = typeof name === 'string' ? name.replace(/^minecraft:/, '') : undefined;
  return dimensions.has(value) ? value : undefined;
}

function point(value) {
  if (!value || !['x', 'y', 'z'].every(axis => Number.isFinite(value[axis]))) return;
  return { x: value.x, y: value.y, z: value.z };
}

function samePoint(left, right) {
  return left.x === right.x && left.y === right.y && left.z === right.z;
}

function quantity(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function count(stacks, match) {
  return stacks.reduce((total, stack) => total + (quantity(stack.count) && match(stack.name) ? stack.count : 0), 0);
}

function freshHandOff(status, foreground, survival) {
  return status.activity?.owner === 'idle' && status.activity?.activeAction === null &&
    foreground?.active === null && foreground.awaitingResult === null && !foreground.storageError &&
    status.position.onGround !== false && status.vitals.burning !== true && status.position.inLava !== true &&
    !(survival?.dangers ?? []).some(danger => danger.unresolved && !danger.stale);
}

function updateProgress(previous = {}, receipts, status) {
  const progress = { ...previous, waypoints: { ...previous.waypoints }, receipts: [...(previous.receipts ?? [])] };
  const currentDimension = dimension(status.dimension);
  if (currentDimension === 'the_nether') progress.visitedNether = true;
  const observe = (key, value, where, receipt, extra = {}) => {
    const location = point(value);
    const observedAt = receipt.at ?? status.observedAt;
    if (!location || (progress.waypoints[key] && Date.parse(progress.waypoints[key].observedAt) > Date.parse(observedAt))) return;
    progress.waypoints[key] = { position: location, dimension: where, observedAt, ...(receipt.id && { receipt: receipt.id }), ...extra };
  };
  for (const receipt of receipts) {
    const { id, result } = receipt;
    if (!result || (id && progress.receipts.includes(id))) continue;
    if (receipt.at && (!Number.isFinite(Date.parse(receipt.at)) || Date.parse(receipt.at) > Date.parse(status.observedAt))) continue;
    if (id) progress.receipts.push(id);
    const objective = result.objective;
    const facts = objective?.verified;
    const navigation = result.navigation;
    if (objective?.kind === 'nether_portal' && result.status === 'succeeded') {
      const arrived = dimension(facts?.arrived);
      const from = dimension(facts?.from);
      if (arrived === 'the_nether' || from === 'the_nether') progress.visitedNether = true;
      if (from && arrived) observe(from === 'the_nether' ? 'netherReturn' : 'overworldPortal', facts.portal, from, receipt);
      if (arrived) observe(arrived === 'the_nether' ? 'netherReturn' : 'overworldPortal', facts.returnPortal, arrived, receipt);
    }
    if (objective?.kind === 'fortress_sortie') {
      if (facts?.returned === true) {
        progress.visitedNether = true;
        observe('netherReturn', facts.returnPortal, 'the_nether', receipt);
      }
      observe('fortress', facts?.fortress?.position, 'the_nether', receipt);
    }
    if (result.status === 'succeeded' && navigation && dimension(navigation.startDimension) !== dimension(navigation.endDimension)) {
      for (const name of [navigation.startDimension, navigation.endDimension]) {
        if (dimension(name) === 'the_nether') progress.visitedNether = true;
      }
      if (dimension(navigation.startDimension) === 'the_nether' && dimension(navigation.endDimension) === 'overworld')
        observe('netherReturn', navigation.target, 'the_nether', receipt);
    }
    if (objective?.kind === 'stronghold' && facts?.frame) {
      observe('strongholdFrame', facts.frame, 'overworld', receipt);
      if (facts.activated === true) observe('openEndPortal', facts.portal, 'overworld', receipt);
    }
    if (result.confirmation?.block === 'end_portal_frame' && dimension(result.dimension) === 'overworld')
      observe('strongholdFrame', result.confirmation.position, 'overworld', receipt);
    if (result.portal?.kind === 'end' && dimension(result.dimension) === 'overworld') {
      observe('strongholdFrame', result.target, 'overworld', receipt, { ...(quantity(result.portal.eyesAfter) &&
        result.portal.eyesAfter <= 12 && { missingSockets: 12 - result.portal.eyesAfter }) });
      if (result.portal.activated && result.portal.portalAfter === 9)
        observe('openEndPortal', result.portal.center, 'overworld', receipt);
    }
    if (result.status === 'succeeded' && result.blocks) {
      const blocks = result.blocks;
      const where = dimension(blocks.dimension);
      const reads = Array.isArray(blocks.cells) ? blocks.cells : [];
      for (const [key, block] of [['netherReturn', 'nether_portal'], ['overworldPortal', 'nether_portal'],
        ['openEndPortal', 'end_portal'], ['strongholdFrame', 'end_portal_frame']]) {
        const old = progress.waypoints[key];
        if (old?.dimension === where && Date.parse(receipt.at ?? status.observedAt) >= Date.parse(old.observedAt) &&
            reads.some(cell => samePoint(cell, old.position) && cell.name !== block && !['unknown', 'unloaded'].includes(cell.name)))
          delete progress.waypoints[key];
      }
      for (const group of blocks.find ?? []) {
        if (group.name === 'nether_portal' && where === 'the_nether' && !progress.waypoints.netherReturn &&
          group.listed?.[0]?.name === 'nether_portal') observe('netherReturn', group.listed[0], where, receipt);
        if (group.name === 'end_portal_frame' && where === 'overworld' && !progress.waypoints.strongholdFrame &&
          group.listed?.[0]?.name === 'end_portal_frame') observe('strongholdFrame', group.listed[0], where, receipt);
      }
    }
    if (objective?.kind === 'dragon_fight' && facts) {
      const previousBed = progress.bed ?? {};
      if (facts.oneCycle === true || facts.dragonDeathObserved === true) progress.bed = { ...previousBed, dying: true };
      else if (quantity(facts.bedsCarried) && facts.bedsCarried < fightBedMinimum && !previousBed.dying) {
        progress.bed = { ...previousBed, shortfallVerified: true, observedAt: receipt.at ?? status.observedAt };
      } else if (quantity(facts.bedsUsed) && facts.bedsUsed > 0 && !previousBed.dying) {
        progress.bed = { used: facts.bedsUsed,
          ...(Number.isFinite(facts.bedDamage) && { damage: Math.round(facts.bedDamage) }),
          observedAt: receipt.at ?? status.observedAt };
      }
    }
  }
  progress.receipts = progress.receipts.slice(-32);
  return progress;
}

function endKit(readiness) {
  const kit = readiness?.entryKit;
  if (!Array.isArray(kit) || kit.length !== 5 || !kit.every(item => typeof item.recommendation === 'string' &&
    quantity(item.carried) && quantity(item.required) && item.required > 0)) return null;
  return kit.map(({ recommendation, carried, required }) => ({ item: recommendation, carried, required }));
}

function viableBedRetry(stacks, status, progress, beds) {
  const dragon = status.endFight?.dragons?.find(entity => entity.health > 0 && entity.phaseName !== 'dying');
  if ((!progress.bed?.used && !progress.bed?.shortfallVerified) ||
      progress.bed.dying || !dragon || beds >= fightBedMinimum) return true;
  const drops = status.nearby?.droppedItems;
  return !Array.isArray(drops) || beds + count(drops, name => typeof name === 'string' && name.endsWith('_bed')) >= fightBedMinimum ||
    count(stacks, name => typeof name === 'string' && (name.endsWith('_wool') || name === 'string')) > 0;
}

export function resolveHardcoreStage({ status, foreground, survival, previous, receipts = [], now = Date.now(), terminal }) {
  if (!status || terminal) return null;
  const observedAt = status.observedAt;
  const observedTime = Date.parse(observedAt);
  const where = dimension(status.dimension);
  if (!where || !Number.isFinite(observedTime) || observedTime > now + 1000 || now - observedTime > maxObservationAge ||
      status.gameMode !== 'survival' || !(status.vitals?.health > 0) || !point(status.position) ||
      !Array.isArray(status.inventory?.stacks)) return null;
  const progress = updateProgress(previous, receipts, status);
  const stacks = status.inventory.stacks;
  const stock = Object.fromEntries(['blaze_rod', 'blaze_powder', 'ender_pearl', 'ender_eye', 'arrow', 'shield']
    .map(name => [name, count(stacks, item => item === name)]));
  const beds = count(stacks, name => typeof name === 'string' && name.endsWith('_bed'));
  const starterPickaxe = stacks.find(stack => startingPickaxes.has(stack.name) && (!stack.durability || stack.durability.remaining > 0));
  const readiness = status.hardcoreReadiness;
  const food = quantity(readiness?.autoEdibleFood) ? readiness.autoEdibleFood : null;
  if (where === 'overworld' && starterPickaxe && food > 0) progress.established = true;
  const kit = endKit(readiness);
  const kitReady = kit !== null && kit.every(item => item.carried >= item.required);
  const frame = progress.waypoints.strongholdFrame;
  const knownSockets = frame ? frame.missingSockets ?? portalSocketCount : undefined;
  const socketTarget = progress.waypoints.openEndPortal ? 0 : knownSockets ??
    (progress.strongholdDeparted ? portalSocketCount : undefined);
  const eyeTarget = socketTarget ?? initialEyeTarget;
  const powderTarget = socketTarget ?? initialPowderTarget;
  const powderEquivalent = stock.ender_eye + stock.blaze_powder + 2 * stock.blaze_rod;
  const materialsReady = powderEquivalent >= powderTarget || stock.ender_eye >= eyeTarget;

  let stage;
  if (where === 'the_end') stage = viableBedRetry(stacks, status, progress, beds) ? 'dragon_bed' : 'dragon_recovery';
  else if (where === 'the_nether') stage = 'blaze_materials';
  else if (kitReady && stock.ender_eye >= eyeTarget) stage = 'stronghold';
  else if (materialsReady) stage = 'end_kit';
  else if (progress.visitedNether) stage = 'blaze_materials';
  else stage = progress.established ? 'nether_entry' : 'establish';

  const missingRods = Math.max(0, Math.ceil((powderTarget - powderEquivalent) / 2));
  const pearlTarget = Math.max(0, eyeTarget - stock.ender_eye);
  const missingPearls = Math.max(0, pearlTarget - stock.ender_pearl);
  const focus = stage === 'blaze_materials'
    ? (where === 'overworld' ? 'return_to_nether' : missingRods ? 'collect_rods' : 'return_home')
    : stage === 'end_kit' ? (missingPearls ? 'collect_pearls' : stock.ender_eye < eyeTarget ? 'craft_eyes' : 'finish_kit') : stage;
  const handoff = { focus, usableFood: food, dimension: where, observedAt, position: point(status.position),
    health: status.vitals.health, hunger: status.vitals.food, freeSlots: status.inventory.freeSlots,
    equipped: stacks.filter(stack => stack.held || ['head', 'torso', 'legs', 'feet', 'off-hand'].includes(stack.location))
      .map(({ held, location, name, durability }) => ({ slot: held ? 'hand' : location, item: name, remaining: durability?.remaining })),
    shieldsCarried: stock.shield,
    nearbyHostiles: (status.nearby?.hostiles ?? []).slice(0, 4).map(({ name, distance, position }) =>
      ({ name, distance, position: point(position) })),
  };
  const relevant = {
    establish: { starterPickaxe: starterPickaxe?.name ?? null, usableFood: food },
    nether_entry: { starterPickaxe: starterPickaxe?.name ?? null, usableFood: food, arrows: stock.arrow, entryTargets: { food: 16, arrows: 32, lowerSupplyArrows: 16 } },
    blaze_materials: { usableFood: food, arrows: stock.arrow, rods: stock.blaze_rod, powder: stock.blaze_powder, eyes: stock.ender_eye,
      powderEquivalent, powderTarget, missingRods, rodTarget: stock.blaze_rod + missingRods,
      pearls: stock.ender_pearl, pearlTarget, missingPearls },
    end_kit: { kit, eyes: stock.ender_eye, eyeTarget, pearls: stock.ender_pearl,
      rodAndPowder: stock.blaze_powder + 2 * stock.blaze_rod,
      missingPearls, pearlTarget,
      missingPowder: Math.max(0, eyeTarget - powderEquivalent) },
    stronghold: { kit, eyes: stock.ender_eye, eyeTarget },
    dragon_bed: { beds, obsidian: count(stacks, name => name === 'obsidian'), usableFood: food,
      scaffold: status.mobility?.scaffold, previousAttempt: progress.bed,
      observedDragons: status.endFight?.dragons?.map(({ health, phaseName }) => ({ health, phase: phaseName })) },
    dragon_recovery: { beds, usableFood: food, arrows: stock.arrow, previousAttempt: progress.bed },
  };
  const waypointKeys = {
    nether_entry: ['overworldPortal'],
    blaze_materials: ['overworldPortal', 'netherReturn', 'fortress'],
    end_kit: ['strongholdFrame', 'openEndPortal'],
    stronghold: ['strongholdFrame', 'openEndPortal'],
  };
  const waypoints = Object.fromEntries((waypointKeys[stage] ?? []).flatMap(key => {
    const known = progress.waypoints[key];
    return known ? [[key, { ...known, recheck: observedTime - Date.parse(known.observedAt) > maxWaypointAge }]] : [];
  }));
  return { stage, label: assignments[stage][0], observedAt, progress,
    handoff: { ...handoff, ...relevant[stage], ...(Object.keys(waypoints).length && { waypoints }) },
    canRotate: freshHandOff(status, foreground, survival),
  };
}
