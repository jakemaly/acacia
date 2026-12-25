export interface TargetFacts {
  readonly inReach: boolean;
  readonly visible: boolean;
  readonly hasHitUs: boolean;
  readonly safeDropGround: boolean;
  readonly distance: number;
}

export function compareTargets(left: TargetFacts, right: TargetFacts): number {
  for (const key of ["inReach", "visible"] as const) {
    if (left[key] !== right[key]) return left[key] ? -1 : 1;
  }
  if (left.distance !== right.distance) return left.distance - right.distance;
  for (const key of ["hasHitUs", "safeDropGround"] as const) {
    if (left[key] !== right[key]) return left[key] ? -1 : 1;
  }
  return 0;
}
