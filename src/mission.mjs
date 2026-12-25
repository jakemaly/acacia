const reserved = new Set(['blaze_rod', 'blaze_powder', 'ender_pearl', 'ender_eye']);
const foodDrops = new Set(['porkchop', 'beef', 'chicken', 'mutton', 'rabbit']);
const gated = new Set(['fortress_sortie', 'pearls', 'stronghold', 'dragon_fight', 'nether_portal']);
const direct = new Map([['locate_stronghold', 'stronghold'], ['enter_end_portal', 'stronghold'],
  ['hunt_endermen_under_umbrella', 'pearls']]);

function conflict(stage, h, kind, objective, hunt) {
  if (kind === 'stronghold' && stage !== 'stronghold') return 'Finish the supply and Eye checks before departing.';
  if (kind === 'dragon_fight' && !stage.startsWith('dragon_')) return 'Enter the End first.';
  if (kind === 'nether_portal' && (stage === 'stronghold' || stage.startsWith('dragon_'))) return 'The Nether trip is complete.';
  if (kind === 'fortress_sortie' || hunt?.drop_name === 'blaze_rod') {
    if (h.dimension !== 'the_nether' || !h.missingRods) return 'No rod hunt is due here. Use the return portal if the budget is met.';
    if (kind === 'fortress_sortie' && (objective.rods ?? 8) !== h.rodTarget)
      return `Set rods to the carried target ${h.rodTarget}. Only ${h.missingRods} more are needed.`;
    if (hunt?.count > h.missingRods) return `Request at most ${h.missingRods} more rods.`;
  }
  if (kind === 'pearls' || hunt?.drop_name === 'ender_pearl') {
    if (!h.missingPearls) return 'The current assignment needs no pearl hunt.';
    if (stage === 'blaze_materials' && (h.missingRods || h.dimension !== 'the_nether'))
      return 'Finish the rod budget before a pearl expedition.';
    if (objective?.kind === 'pearls' && ((objective.pearls ?? 15) > h.pearlTarget || (objective.pearls ?? 15) <= h.pearls))
      return `Set pearls to the carried target ${h.pearlTarget}. You have ${h.pearls}.`;
    if (hunt?.count > h.missingPearls) return `Request at most ${h.missingPearls} more pearls.`;
  }
  if (foodDrops.has(hunt?.drop_name) && h.usableFood != null) {
    const deficit = Math.max(0, 16 - h.usableFood);
    if (!deficit || (hunt.count ?? 1) > deficit)
      return deficit ? `Request at most ${deficit} more food drops before cooking.` : 'Food reserve met. Resume the current assignment.';
  }
}

export function missionTool(tool, { stage, sample, record, ledger }) {
  return { ...tool, async execute(id, args, signal, ...rest) {
    const objective = tool.label === 'run_objective' ? args.objective : undefined;
    const hunt = tool.label === 'collect_mob_drop' ? args : objective?.hunt;
    const kind = objective?.kind ?? direct.get(tool.label);
    let reason, focus;
    if (tool.label === 'drop_item' && Array.isArray(args.items) && args.items.some(item => reserved.has(item?.item_name))) {
      reason = 'Keep rods, powder, pearls and Eyes. Discard replaceable clutter.';
    } else if (gated.has(kind) || hunt) {
      const latest = await sample(signal);
      signal?.throwIfAborted();
      focus = latest?.handoff.focus;
      if (!latest) reason = 'No fresh survival observation. Check view_status before committing.';
      else if (latest.stage !== stage) reason = 'The assignment changed. Finish pending work and allow handoff.';
      else {
        const h = latest.handoff;
        reason = conflict(stage, h, kind, objective, hunt);
        if (!reason && (kind === 'pearls' || hunt?.drop_name === 'ender_pearl') && ledger?.emptyHuntsHere(h)) {
          const end = objective?.approach?.at?.(-1);
          const moved = end && Math.hypot(end.x - h.position.x, end.z - h.position.z) > 12;
          if (!objective?.search?.length && !moved)
            reason = 'Two hunts here ended with the same pearl count. Search a different area or take a verified route beyond 12 blocks.';
        }
      }
    }
    if (!reason) {
      if (objective?.kind === 'pearls' && objective.terrain_aware === undefined)
        args = { ...args, objective: { ...objective, terrain_aware: true } };
      return tool.execute(id, args, signal, ...rest);
    }
    record('mission_refused', { stage, tool: tool.label, focus, reason });
    return { isError: true, content: [{ type: 'text', text: `No action started. ${reason}${focus ? ' Focus on ' + focus + '.' : ''}` }] };
  } };
}
