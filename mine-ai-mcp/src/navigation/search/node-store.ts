import type { GeneratedMovement, PlanningState } from "../movements/catalogue.js";

const INITIAL_CAPACITY = 1024;

export class NodeStore {
  #capacity = INITIAL_CAPACITY;
  length = 0;
  key = new Float64Array(INITIAL_CAPACITY);
  cost = new Float64Array(INITIAL_CAPACITY);
  heuristic = new Float64Array(INITIAL_CAPACITY);
  estimate = new Float64Array(INITIAL_CAPACITY);
  remaining = new Int32Array(INITIAL_CAPACITY);
  depth = new Int32Array(INITIAL_CAPACITY);
  parent = new Int32Array(INITIAL_CAPACITY);
  readonly state: PlanningState[] = [];
  readonly finish: (GeneratedMovement | null)[] = [];

  add(
    key: number,
    state: PlanningState,
    cost: number,
    heuristic: number,
    estimate: number,
    depth: number,
    parent: number,
    finish: GeneratedMovement | null,
  ): number {
    const node = this.length;
    if (node === this.#capacity) this.#grow();
    this.key[node] = key;
    this.cost[node] = cost;
    this.heuristic[node] = heuristic;
    this.estimate[node] = estimate;
    this.remaining[node] = state.node.remainingScaffolds;
    this.depth[node] = depth;
    this.parent[node] = parent;
    this.state[node] = state;
    this.finish[node] = finish;
    this.length = node + 1;
    return node;
  }

  feet(node: number) {
    return this.state[node]!.node.feet;
  }

  #grow(): void {
    this.#capacity *= 2;
    this.key = grown(this.key, this.#capacity);
    this.cost = grown(this.cost, this.#capacity);
    this.heuristic = grown(this.heuristic, this.#capacity);
    this.estimate = grown(this.estimate, this.#capacity);
    this.remaining = grown(this.remaining, this.#capacity);
    this.depth = grown(this.depth, this.#capacity);
    this.parent = grown(this.parent, this.#capacity);
  }
}

function grown<T extends Float64Array | Int32Array>(column: T, capacity: number): T {
  const wider = new (column.constructor as new (length: number) => T)(capacity);
  wider.set(column);
  return wider;
}
