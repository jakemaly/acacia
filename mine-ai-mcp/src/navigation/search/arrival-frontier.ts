import type { NodeStore } from "./node-store.js";

export class ArrivalFrontier {
  readonly #store: NodeStore;
  readonly #live = new Map<number, number>();
  readonly #several = new Map<number, number[]>();

  constructor(store: NodeStore) {
    this.#store = store;
  }

  dominated(feetKey: number, remaining: number, cost: number): boolean {
    const store = this.#store;
    const several = this.#several.get(feetKey);
    if (several) {
      for (const node of several) if (store.remaining[node]! >= remaining && store.cost[node]! <= cost) return true;
      return false;
    }
    const node = this.#live.get(feetKey);
    return node !== undefined && store.remaining[node]! >= remaining && store.cost[node]! <= cost;
  }

  keep(node: number): void {
    const store = this.#store;
    const feetKey = store.key[node]!;
    const remaining = store.remaining[node]!;
    const cost = store.cost[node]!;
    const several = this.#several.get(feetKey);
    if (several) {
      let kept = 0;
      for (const known of several) {
        if (store.remaining[known]! <= remaining && store.cost[known]! >= cost) continue;
        several[kept] = known;
        kept += 1;
      }
      several.length = kept;
      several.push(node);
      if (kept === 0) {
        this.#several.delete(feetKey);
        this.#live.set(feetKey, node);
      }
      return;
    }
    const known = this.#live.get(feetKey);
    if (known === undefined || (store.remaining[known]! <= remaining && store.cost[known]! >= cost)) {
      this.#live.set(feetKey, node);
      return;
    }
    this.#live.delete(feetKey);
    this.#several.set(feetKey, [known, node]);
  }

  isLive(node: number): boolean {
    const feetKey = this.#store.key[node]!;
    const live = this.#live.get(feetKey);
    if (live !== undefined) return live === node;
    return this.#several.get(feetKey)?.includes(node) ?? false;
  }
}
