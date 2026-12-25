export interface CombatTacticalFacts {
  readonly creepers: readonly { id: number; distance: number; swelling: boolean; observed: boolean; exposed?: boolean; fuseRemainingTicks?: number }[];
  readonly clearancePending: boolean;
  readonly retreatPermitted: boolean;
  readonly escapeAvailable: boolean;
  readonly counterTarget: number | null;
  readonly counterReady: boolean;
  readonly barrier: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly stationaryCommitment: boolean;
  readonly footingRecovery: boolean;
  readonly shield: { available: boolean; raised: boolean };
  readonly projectile: { imminent: boolean; aligned: boolean; coversAll: boolean; impactInTicks: number | null } | null;
  readonly meleeImminent: boolean;
  readonly quarryId?: number;
}
const CLOSE_EXPOSURE_DISTANCE = 4;
export type CombatTactic =
  | { readonly kind: "recover_footing" }
  | { readonly kind: "constrained"; readonly reason: "retreat_prohibited" }
  | { readonly kind: "escape"; readonly reason: "active_fuse" | "close_exposure" | "unfinished_clearance"; readonly threatIds: readonly number[] }
  | { readonly kind: "counter_blast"; readonly targetId: number }
  | { readonly kind: "blast_barrier"; readonly cell: { readonly x: number; readonly y: number; readonly z: number } }
  | { readonly kind: "brace_blast" }
  | { readonly kind: "guard" }
  | { readonly kind: "act" };

export function decideCombatTactic(facts: CombatTacticalFacts): CombatTactic {
  if (facts.footingRecovery) return { kind: "recover_footing" };
  const escape = creeperEscape(facts);
  if (escape) {
    if (facts.shield.available && facts.creepers.some(threat => threat.distance <= 8 && threat.swelling &&
      (threat.fuseRemainingTicks ?? 0) <= 7)) return { kind: "brace_blast" };
    if (facts.retreatPermitted && facts.escapeAvailable) return escape;
    if (facts.counterTarget !== null && facts.counterReady) return { kind: "counter_blast", targetId: facts.counterTarget };
    if (facts.barrier) return { kind: "blast_barrier", cell: facts.barrier };
    if (facts.retreatPermitted || facts.shield.available || facts.counterTarget !== null) return { kind: "brace_blast" };
    return { kind: "constrained", reason: "retreat_prohibited" };
  }
  const creeperQuarry = facts.creepers.some(threat => threat.id === facts.quarryId);
  const incidental = facts.quarryId === undefined || creeperQuarry ? [] : facts.creepers.filter(threat =>
    threat.distance <= CLOSE_EXPOSURE_DISTANCE && threat.exposed !== false);
  if (incidental.length && facts.retreatPermitted && facts.escapeAvailable)
    return { kind: "escape", reason: "close_exposure", threatIds: incidental.map(threat => threat.id) };
  const projectile = facts.projectile;
  if (facts.shield.available && projectile &&
    (projectile.imminent || !projectile.aligned || !facts.shield.raised)) return { kind: "guard" };
  if (facts.shield.available && facts.meleeImminent && !facts.shield.raised) return { kind: "guard" };
  return { kind: "act" };
}

export function creeperEscape(facts: Pick<CombatTacticalFacts, "creepers" | "stationaryCommitment" | "clearancePending">): Extract<CombatTactic, { kind: "escape" }> | null {
  const fuses = facts.creepers.filter(threat => threat.distance <= 8 && threat.swelling);
  const closing = facts.stationaryCommitment ? facts.creepers.filter(threat => threat.distance <= CLOSE_EXPOSURE_DISTANCE && threat.exposed !== false) : [];
  const reason = fuses.length ? "active_fuse" : closing.length ? "close_exposure" : facts.clearancePending ? "unfinished_clearance" : null;
  return reason ? { kind: "escape", reason, threatIds: (fuses.length ? fuses : closing.length ? closing : facts.creepers).map(threat => threat.id) } : null;
}

export function creeperEscapeAdmits(escape: Extract<CombatTactic, { kind: "escape" }>): readonly number[] {
  return escape.reason === "unfinished_clearance" ? [] : escape.threatIds;
}
