import { isDeepStrictEqual } from 'node:util';

const ironPickaxe = 'iron_pickaxe';
const shield = 'shield';
const ironMiningTools = new Set(['stone_pickaxe', ironPickaxe, 'diamond_pickaxe', 'netherite_pickaxe']);
const decision = reason => ({ kind: 'decision', reason });
const complete = { kind: 'complete' };
const objective = (work, rationale) => ({ kind: 'objective', objective: work, rationale });

export function deterministicProfileForFixture(fixture) {
  if (fixture?.id === 'harness-prepare-loadout') {
    return { kind: 'prepare_loadout', workstation: { x: 20, y: 141, z: 0 } };
  }
  if (fixture?.id === 'harness-fortress-return') {
    const sortie = fixture.controller?.arguments?.objective;
    if (sortie?.kind === 'fortress_sortie') return { kind: 'fortress_return', sortie };
  }
  return null;
}

function inventory(stacks, item) {
  return stacks.filter(stack => stack.name === item).reduce((total, stack) => total + stack.count, 0);
}

function prepareLoadout(profile, stacks) {
  const missingPickaxe = Number(inventory(stacks, ironPickaxe) === 0);
  const shields = stacks.filter(stack => stack.name === shield);
  const missingShields = Math.max(0, 2 - inventory(stacks, shield));
  if (!missingPickaxe && !missingShields) {
    const equipped = shields.some(stack => stack.location === 'off-hand' && stack.durability && stack.durability.remaining === stack.durability.maximum);
    if (equipped) return complete;
    const fresh = shields.find(stack => Number.isSafeInteger(stack.slot) && stack.durability && stack.durability.remaining === stack.durability.maximum);
    return fresh ? objective({ kind: 'prepare', equip: { items: [{ item_name: shield, destination: 'off-hand', source_slot: fresh.slot }] } },
      'Equip a confirmed full-durability shield from the live inventory.')
      : decision('No full-durability shield is observed in the existing loadout.');
  }

  const smeltCount = Math.max(0, missingPickaxe * 3 + missingShields + 1 - inventory(stacks, 'iron_ingot'));
  const oreCount = Math.max(0, smeltCount - inventory(stacks, 'raw_iron'));
  if (oreCount && !stacks.some(stack => ironMiningTools.has(stack.name))) return decision('The observed inventory lacks a pickaxe that can mine the known iron ore.');
  if (smeltCount && (!inventory(stacks, 'furnace') || !inventory(stacks, 'coal')))
    return decision('The configured iron cook needs a carried furnace and coal.');

  return objective({ kind: 'prepare', workstation: profile.workstation,
    ...(oreCount ? { gather: [{ block_name: 'iron_ore', count: oreCount }] } : {}),
    ...(smeltCount ? { smelt: { item_name: 'raw_iron', count: smeltCount, fuel_item_name: 'coal', temporary_workstation: true } } : {}),
    craft: { items: [
      ...(missingPickaxe ? [{ item_name: ironPickaxe, count: 1, equip_to: 'hand' }] : []),
      ...(missingShields ? [{ item_name: shield, count: missingShields, equip_to: 'off-hand' }] : []),
    ] },
  }, 'Gather and cook the observed iron deficit, then craft and equip the missing loadout.');
}

export function nextDeterministicObjective(profile, { status, previous, previousObjective } = {}) {
  const dimension = status?.dimension?.replace(/^minecraft:/, '');
  const stacks = status?.inventory?.stacks;
  if (!dimension || !Array.isArray(stacks) || !Number.isFinite(status?.vitals?.health) || status.vitals.health <= 0)
    return decision('A fresh living bot, dimension, and inventory could not be verified.');
  if (status.foreground?.active || status.foreground?.awaitingResult || status.foreground?.storageError)
    return decision('An existing foreground owner or unretrieved result must be reconciled first.');

  let next;
  if (profile?.kind === 'prepare_loadout') {
    next = dimension === 'overworld' ? prepareLoadout(profile, stacks) : decision('The known preparation site is in the Overworld.');
  } else if (profile?.kind === 'fortress_return') {
    const target = profile.sortie.rods;
    const carried = inventory(stacks, 'blaze_rod');
    if (dimension === 'overworld') return carried >= target ? complete : decision(`Returned with ${carried}/${target} blaze rods; a new safe acquisition route is needed.`);
    next = dimension === 'the_nether' ? objective(profile.sortie, 'Gather the missing observed blaze rods and take the known return portal.')
      : decision('The known fortress route requires the Nether.');
  } else return decision('This scene has no configured deterministic progression.');

  if (next.kind !== 'objective') return next;
  if (previous && (previous.kind === 'runtime_failure' || previous.objective?.steps?.some(step => step.status === 'unknown')))
    return decision('The last objective left uncertain physical effects; inspect current terrain or inventory before another attempt.');
  if (previousObjective && isDeepStrictEqual(next.objective, previousObjective))
    return decision(previous?.objective?.blocked || 'Fresh observations do not support repeating the same objective.');
  return next;
}
