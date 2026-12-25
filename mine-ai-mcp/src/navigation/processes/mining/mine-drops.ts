import type { Bot } from "mineflayer";
import { asVec3, cellKey } from "../../../utils/index.js";
import type { BlockPosition } from "../../../utils/geometry.js";
import { withinItemPickupReach } from "../../world/item-geometry.js";
import type { MineRequest, MineTarget } from "./mine-process.js";

const DROP_PROXIMITY_SQUARED = 9;

const DROP_LOITER_MS = 250;

const OBSERVED_DROP_SETTLE_MS = 1_500;

export const DROP_PICKUP_TIMEOUT_MS = 3_000;

export class MineDropTracker {
  readonly #observedDrops = new Map<
    number,
    {
      readonly position: BlockPosition;
      readonly inventoryGainWhenSeen: number;
      readonly disappearedAt?: number;
    }
  >();
  readonly #anticipatedDrops = new Map<string, { readonly position: BlockPosition; readonly expiresAt: number }>();
  readonly #touching = new Map<number, { readonly since: number; readonly inventoryGain: number }>();

  constructor(
    private readonly bot: Bot,
    private readonly request: Pick<MineRequest, "observedInventoryGain" | "ignoredDropIds" | "now">,
    private readonly droppedBlacklist: ReadonlySet<number>,
    private readonly anticipatedBlacklist: ReadonlySet<string>,
  ) {}

  inFlight(entityId: number): boolean {
    const entity = this.bot.entities[entityId];
    if (!entity || !entity.velocity || entity.velocity.y === 0) return false;
    const air = (position: typeof entity.position): boolean => {
      const block = this.bot.blockAt(position.floored());
      return block !== null && ["air", "cave_air", "void_air"].includes(block.name);
    };
    return air(entity.position) && air(entity.position.offset(0, -0.01, 0));
  }

  noteBreak(position: BlockPosition, now: number): void {
    this.#anticipatedDrops.set(cellKey(position), { position, expiresAt: now + DROP_LOITER_MS });
  }

  pickupStalled(entityId: number, now: number): boolean {
    const touching = this.#touching.get(entityId);
    return touching !== undefined && now - touching.since >= DROP_PICKUP_TIMEOUT_MS;
  }

  update(targets: readonly MineTarget[]): MineTarget[] {
    const found = [...targets];
    const observedAt = (this.request.now ?? Date.now)();
    for (const [key, anticipated] of this.#anticipatedDrops) {
      if (anticipated.expiresAt <= observedAt || this.anticipatedBlacklist.has(key)) {
        this.#anticipatedDrops.delete(key);
        continue;
      }

      const spawnedItem = Object.values(this.bot.entities ?? {})
        .filter((entity) => entity.name === "item")
        .filter((entity) => !this.droppedBlacklist.has(entity.id) && !this.request.ignoredDropIds?.has(entity.id))
        .filter((entity) => entity.position.distanceSquared(asVec3(anticipated.position)) <= DROP_PROXIMITY_SQUARED)
        .sort(
          (left, right) =>
            left.position.distanceSquared(asVec3(anticipated.position)) -
            right.position.distanceSquared(asVec3(anticipated.position)),
        )[0];
      if (spawnedItem) {
        if (!found.some((target) => target.kind === "drop" && target.entityId === spawnedItem.id)) {
          found.push({ position: spawnedItem.position.floored(), kind: "drop", entityId: spawnedItem.id });
        }
      } else if (!found.some((target) => cellKey(target.position) === key)) {
        found.push({ position: anticipated.position, kind: "anticipated_drop" });
      }
    }

    for (const target of found) {
      if (target.kind !== "drop") continue;
      this.#observedDrops.set(target.entityId, {
        position: target.position,
        inventoryGainWhenSeen: this.request.observedInventoryGain(),
      });
    }

    const feet = this.bot.entity?.position;
    const gain = this.request.observedInventoryGain();
    const overlapped = new Set<number>();
    for (const target of found) {
      if (target.kind !== "drop") continue;
      const entity = this.bot.entities[target.entityId];
      if (!feet || !entity || !withinItemPickupReach(feet, entity)) continue;
      overlapped.add(target.entityId);
      const touching = this.#touching.get(target.entityId);
      if (touching === undefined || touching.inventoryGain !== gain) {
        this.#touching.set(target.entityId, { since: observedAt, inventoryGain: gain });
      }
    }
    for (const entityId of this.#touching.keys()) {
      if (!overlapped.has(entityId)) this.#touching.delete(entityId);
    }

    for (const [entityId, observed] of this.#observedDrops) {
      if (this.droppedBlacklist.has(entityId)) {
        this.#observedDrops.delete(entityId);
        continue;
      }
      if (this.bot.entities[entityId]) continue;
      if (this.request.observedInventoryGain() > observed.inventoryGainWhenSeen) {
        this.#observedDrops.delete(entityId);
        continue;
      }

      const disappearedAt = observed.disappearedAt ?? observedAt;
      if (observedAt - disappearedAt >= OBSERVED_DROP_SETTLE_MS) {
        this.#observedDrops.delete(entityId);
        continue;
      }
      this.#observedDrops.set(entityId, { ...observed, disappearedAt });
      found.push({ kind: "settling_drop", position: observed.position, entityId });
    }

    return found;
  }
}
