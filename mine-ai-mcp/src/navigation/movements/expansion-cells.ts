import type { PlanningOverlay } from "./planning-overlay.js";
import { type BlockObservation, type BlockPosition, UNLOADED, type WorldView } from "../world/world.js";
import type { Dig } from "./excavation.js";
import type { MovementPolicy, PolicyDecision } from "./policy.js";

export const FEET = 0;
export const HEAD = 1;
export type CellRole = typeof FEET | typeof HEAD;

export const NO_CELL = -1;

const NO_BRINGS: readonly BlockPosition[] = Object.freeze([]);

const UNKNOWN = 0;
const REFUSED = 1;
const PASSABLE = 2;
const CLEARED = 3;

const OPENED = 2;
const DUG = 3;
const COLUMN = 4;

const UNKNOWN_WORLD: WorldView = {
  blockAt: () => UNLOADED,
  revision: 0,
  subscribe: () => () => {},
};

export function policyPenalty(decision: PolicyDecision): number | null {
  if (decision.kind === "prohibited") return null;
  return decision.kind === "penalized" ? decision.cost : 0;
}

const CELL_REACH = 4;
const CELL_RISE = 3;
const CELL_SPAN = 2 * CELL_REACH + 1;
const CELL_LAYERS = 2 * CELL_RISE + 1;
const CELL_SLOTS = CELL_SPAN * CELL_LAYERS * CELL_SPAN;
const INITIAL_OVERFLOW = 64;

export class ExpansionCells {
  #x = 0;
  #y = 0;
  #z = 0;
  #expansion = 0;
  #world: WorldView = UNKNOWN_WORLD;
  #overlay: PlanningOverlay | null = null;
  #untouched = true;
  readonly view: WorldView;

  constructor() {
    const cells = this;
    this.view = {
      blockAt: (x, y, z) => cells.look(x, y, z),
      get revision() {
        return cells.#world.revision;
      },
      subscribe: (listener) => cells.#world.subscribe(listener),
    };
  }

  readonly #stamps = new Uint32Array(CELL_SLOTS);
  readonly #looked: (BlockObservation | undefined)[] = new Array<BlockObservation | undefined>(CELL_SLOTS);
  readonly #stepPenalties: (number | null | undefined)[] = new Array<number | null | undefined>(CELL_SLOTS);

  #capacity = CELL_SLOTS + INITIAL_OVERFLOW;
  #overflowNext = CELL_SLOTS;
  #cellX = new Int32Array(this.#capacity);
  #cellY = new Int32Array(this.#capacity);
  #cellZ = new Int32Array(this.#capacity);
  #stateId = new Int32Array(this.#capacity);
  #clearance = new Int8Array(this.#capacity);
  #activationPenalty = new Float64Array(this.#capacity);
  readonly #activationGroup: (string | null)[] = [];
  #digTicks = new Float64Array(this.#capacity);
  #digPenalty = new Float64Array(this.#capacity);
  #digTool = new Int32Array(this.#capacity);
  readonly #columns: (readonly Dig[] | undefined)[] = [];
  #verdict = new Int8Array(2 * this.#capacity);

  get expansion(): number {
    return this.#expansion;
  }

  begin(feet: BlockPosition, world: WorldView, overlay: PlanningOverlay): void {
    this.#x = feet.x;
    this.#y = feet.y;
    this.#z = feet.z;
    this.#world = world;
    this.#overlay = overlay;
    this.#expansion += 1;
    this.#overflowNext = CELL_SLOTS;
    const edited = overlay.editedCells;
    this.#untouched = edited.length === 0;
    for (const cell of edited) {
      const slot = this.slot(cell.x, cell.y, cell.z);
      if (slot >= 0) this.#looked[slot] = overlay.blockAt(world, cell.x, cell.y, cell.z);
    }
  }

  stepPenalty(x: number, y: number, z: number, policy: MovementPolicy): number | null {
    const slot = this.slot(x, y, z);
    if (slot < 0) return policyPenalty(policy.decideStep(x, y, z, this.#world));
    let penalty = this.#stepPenalties[slot];
    if (penalty === undefined) {
      penalty = policyPenalty(policy.decideStep(x, y, z, this.#untouched ? this.view : this.#world));
      this.#stepPenalties[slot] = penalty;
    }
    return penalty;
  }

  slot(x: number, y: number, z: number): number {
    const dx = x - this.#x + CELL_REACH;
    const dy = y - this.#y + CELL_RISE;
    const dz = z - this.#z + CELL_REACH;
    if (dx < 0 || dx >= CELL_SPAN || dy < 0 || dy >= CELL_LAYERS || dz < 0 || dz >= CELL_SPAN) return -1;
    const slot = (dx * CELL_LAYERS + dy) * CELL_SPAN + dz;
    if (this.#stamps[slot] !== this.#expansion) {
      this.#stamps[slot] = this.#expansion;
      this.#looked[slot] = undefined;
      this.#stepPenalties[slot] = undefined;
      this.#forget(slot);
    }
    return slot;
  }

  prepareSlot(x: number, y: number, z: number): number {
    const slot = this.slot(x, y, z);
    if (slot >= 0) return slot;
    if (this.#overflowNext === this.#capacity) this.#grow();
    const overflow = this.#overflowNext;
    this.#overflowNext += 1;
    this.#forget(overflow);
    return overflow;
  }

  #forget(slot: number): void {
    this.#verdict[2 * slot] = UNKNOWN;
    this.#verdict[2 * slot + 1] = UNKNOWN;
    this.#clearance[slot] = UNKNOWN;
  }

  #grow(): void {
    this.#capacity *= 2;
    this.#cellX = grown(this.#cellX, this.#capacity);
    this.#cellY = grown(this.#cellY, this.#capacity);
    this.#cellZ = grown(this.#cellZ, this.#capacity);
    this.#stateId = grown(this.#stateId, this.#capacity);
    this.#clearance = grown(this.#clearance, this.#capacity);
    this.#activationPenalty = grown(this.#activationPenalty, this.#capacity);
    this.#digTicks = grown(this.#digTicks, this.#capacity);
    this.#digPenalty = grown(this.#digPenalty, this.#capacity);
    this.#digTool = grown(this.#digTool, this.#capacity);
    this.#verdict = grown(this.#verdict, 2 * this.#capacity);
  }

  look(x: number, y: number, z: number): BlockObservation {
    const slot = this.slot(x, y, z);
    if (slot < 0) return this.#overlay!.blockAt(this.#world, x, y, z);
    return (this.#looked[slot] ??= this.#world.blockAt(x, y, z));
  }

  lookSlot(slot: number, x: number, y: number, z: number): BlockObservation {
    if (slot >= CELL_SLOTS) return this.#overlay!.blockAt(this.#world, x, y, z);
    return (this.#looked[slot] ??= this.#world.blockAt(x, y, z));
  }


  prepared(slot: number, role: CellRole): number | undefined {
    const handle = 2 * slot + role;
    const verdict = this.#verdict[handle];
    if (verdict === UNKNOWN) return undefined;
    return verdict === REFUSED ? NO_CELL : handle;
  }

  refuse(slot: number, role: CellRole): number {
    this.#verdict[2 * slot + role] = REFUSED;
    return NO_CELL;
  }

  passable(slot: number, role: CellRole, x: number, y: number, z: number, stateId: number): number {
    this.#place(slot, x, y, z, stateId);
    const handle = 2 * slot + role;
    this.#verdict[handle] = PASSABLE;
    return handle;
  }

  clearanceKnown(slot: number): boolean {
    return this.#clearance[slot] !== UNKNOWN;
  }

  refuseClearance(slot: number): void {
    this.#clearance[slot] = REFUSED;
  }

  settleOpening(slot: number, x: number, y: number, z: number, stateId: number, group: string | null, penalty: number): void {
    this.#place(slot, x, y, z, stateId);
    this.#clearance[slot] = OPENED;
    this.#activationGroup[slot] = group;
    this.#activationPenalty[slot] = penalty;
  }

  settleDig(slot: number, x: number, y: number, z: number, stateId: number, ticks: number, penalty: number, toolType: number | null): void {
    this.#place(slot, x, y, z, stateId);
    this.#clearance[slot] = DUG;
    this.#digTicks[slot] = ticks;
    this.#digPenalty[slot] = penalty;
    this.#digTool[slot] = toolType ?? -1;
  }

  settleColumn(slot: number, x: number, y: number, z: number, stateId: number, digs: readonly Dig[]): void {
    this.#place(slot, x, y, z, stateId);
    this.#clearance[slot] = COLUMN;
    this.#columns[slot] = digs;
  }

  viaClearance(slot: number, role: CellRole): number {
    const handle = 2 * slot + role;
    if (this.#clearance[slot] >= OPENED) {
      this.#verdict[handle] = CLEARED;
      return handle;
    }
    this.#verdict[handle] = REFUSED;
    return NO_CELL;
  }

  #place(slot: number, x: number, y: number, z: number, stateId: number): void {
    this.#cellX[slot] = x;
    this.#cellY[slot] = y;
    this.#cellZ[slot] = z;
    this.#stateId[slot] = stateId;
  }


  cellX(handle: number): number {
    return this.#cellX[handle >> 1]!;
  }

  cellY(handle: number): number {
    return this.#cellY[handle >> 1]!;
  }

  cellZ(handle: number): number {
    return this.#cellZ[handle >> 1]!;
  }

  cellStateId(handle: number): number {
    return this.#stateId[handle >> 1]!;
  }

  #clearanceOf(handle: number): number {
    return this.#verdict[handle] === CLEARED ? this.#clearance[handle >> 1]! : UNKNOWN;
  }

  cellOpens(handle: number): boolean {
    return this.#clearanceOf(handle) === OPENED;
  }

  cellActivationGroup(handle: number): string | null {
    return this.#clearanceOf(handle) === OPENED ? this.#activationGroup[handle >> 1]! : null;
  }

  cellActivationPenalty(handle: number): number {
    return this.#clearanceOf(handle) === OPENED ? this.#activationPenalty[handle >> 1]! : 0;
  }

  cellDug(handle: number): boolean {
    return this.#clearanceOf(handle) >= DUG;
  }

  cellColumn(handle: number): readonly Dig[] | null {
    return this.#clearanceOf(handle) === COLUMN ? this.#columns[handle >> 1]! : null;
  }

  cellDigTicks(handle: number): number {
    return this.#clearanceOf(handle) === DUG ? this.#digTicks[handle >> 1]! : 0;
  }

  cellDigPenalty(handle: number): number {
    return this.#clearanceOf(handle) === DUG ? this.#digPenalty[handle >> 1]! : 0;
  }

  cellDig(handle: number): Dig {
    const slot = handle >> 1;
    const tool = this.#digTool[slot]!;
    return {
      position: { x: this.#cellX[slot]!, y: this.#cellY[slot]!, z: this.#cellZ[slot]! },
      stateId: this.#stateId[slot]!,
      toolType: tool < 0 ? null : tool,
      expectedTicks: this.#digTicks[slot]!,
      penalty: this.#digPenalty[slot]!,
      brings: NO_BRINGS,
    };
  }
}

function grown<T extends Int32Array | Int8Array | Uint8Array | Float64Array>(column: T, capacity: number): T {
  const wider = new (column.constructor as new (length: number) => T)(capacity);
  wider.set(column);
  return wider;
}
