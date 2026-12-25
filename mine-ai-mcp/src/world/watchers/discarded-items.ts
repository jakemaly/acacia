export const DISCARD_MEMORY_MS = 5 * 60 * 1_000;

export interface DiscardedItems {
  remember(entityIds: Iterable<number>, now?: number): void;
  ignored(now?: number): ReadonlySet<number>;
}

export function createDiscardedItems(memoryMs: number = DISCARD_MEMORY_MS): DiscardedItems {
  const expiries = new Map<number, number>();

  const prune = (now: number) => {
    for (const [id, expiresAt] of expiries) if (expiresAt <= now) expiries.delete(id);
  };

  return {
    remember(entityIds, now = Date.now()) {
      prune(now);
      for (const id of entityIds) expiries.set(id, now + memoryMs);
    },
    ignored(now = Date.now()) {
      prune(now);
      return new Set(expiries.keys());
    },
  };
}
