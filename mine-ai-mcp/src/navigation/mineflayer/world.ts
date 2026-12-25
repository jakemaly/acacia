import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  type BlockObservation,
  type BlockTraits,
  type LoadedBlock,
  type WorldChange,
  type WorldView,
  UNLOADED,
  loadedObservation,
  packKey,
} from "../world/world.js";
import { blockClass } from "../../world/block-class.js";
import { damagesOnContact } from "../../world/block-classification.js";

export type MineflayerBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

export const CLIMBABLES = new Set([
  "ladder",
  "vine",
  "weeping_vines",
  "weeping_vines_plant",
  "twisting_vines",
  "twisting_vines_plant",
]);
const INTERACTIVE = new Set([
  "chest",
  "trapped_chest",
  "ender_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "crafting_table",
  "enchanting_table",
  "anvil",
  "brewing_stand",
  "beacon",
  "hopper",
  "dropper",
  "dispenser",
  "lectern",
  "loom",
  "grindstone",
  "smithing_table",
  "cartography_table",
  "stonecutter",
  "note_note",
  "jukebox",
  "respawn_anchor",
  "bell",
]);


function traits(block: MineflayerBlock): BlockTraits {
  const empty = block.boundingBox === "empty";
  const liquid = block.name === "water" ? "water" : block.name === "lava" ? "lava" : null;
  const properties = block.getProperties() as Readonly<Record<string, unknown>>;
  const bottomSlab = block.name.endsWith("_slab") && properties.type === "bottom";
  const parkourTakeoff =
    liquid !== null || CLIMBABLES.has(block.name) || block.name.endsWith("_stairs") || bottomSlab
      ? "prohibited"
      : block.name === "soul_sand"
        ? "short"
        : "normal";
  const openable =
    !block.name.startsWith("iron_") && (block.name.endsWith("_door") || block.name.endsWith("_fence_gate"));
  return {
    empty,
    liquid,
    liquidSource: liquid !== null && (properties.level === "0" || properties.level === 0),
    waterlogged:
      properties.waterlogged === true ||
      properties.waterlogged === "true" ||
      ["seagrass", "tall_seagrass", "kelp", "kelp_plant", "bubble_column"].includes(block.name),
    waterloggable: "waterlogged" in properties,
    climbable: CLIMBABLES.has(block.name),
    openable,
    open: openable && properties.open === true,
    activationGroup: openable ? block.name : null,
    upperHalf: properties.half === "upper",
    falling: block.name === "sand" || block.name === "gravel" || block.name.endsWith("concrete_powder"),
    yielding: block.name === "big_dripleaf",
    damaging: damagesOnContact(block.name),
    ...((block.name === "tall_grass" || block.name === "short_grass") && { liquidUseObstruction: true }),
    interactive:
      INTERACTIVE.has(block.name) ||
      openable ||
      block.name.endsWith("_bed") ||
      block.name.endsWith("_sign") ||
      block.name.endsWith("_button") ||
      block.name.endsWith("shulker_box"),
    parkourTakeoff,
    safeToBreak: block.diggable && liquid === null,
  };
}

export function observeMineflayerBlock(block: MineflayerBlock): LoadedBlock {
  return loadedObservation(
    block.stateId,
    Object.freeze(
      block.shapes.map(([minX, minY, minZ, maxX, maxY, maxZ]) => Object.freeze({ minX, minY, minZ, maxX, maxY, maxZ })),
    ),
    Object.freeze(traits(block)),
  );
}

export function blockReader(bot: Pick<Bot, "blockAt">): (x: number, y: number, z: number) => BlockObservation {
  return (x, y, z) => {
    const block = bot.blockAt(new Vec3(x, y, z));
    return block ? observeMineflayerBlock(block) : UNLOADED;
  };
}

interface PrismarineColumn {
  readonly minY: number;
  readonly worldHeight: number;
  getBlockStateId(position: Vec3): number;
}

interface CachedColumn {
  readonly source: PrismarineColumn;
  readonly minY: number;
  readonly sections: (Uint16Array | null)[];
}

const SECTION_CELLS = 16 * 16 * 16;
const UNREAD = 0xffff;
const CURSOR = new Vec3(0, 0, 0);

function columnKey(chunkX: number, chunkZ: number): number {
  return packKey(chunkX, 0, chunkZ);
}

function cellIndex(x: number, y: number, z: number): number {
  return ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
}

export class MineflayerWorldView implements WorldView {
  readonly #listeners = new Set<(change: WorldChange) => void>();
  readonly #columns = new Map<number, CachedColumn>();
  #lastColumnKey = -1;
  #lastColumn: CachedColumn | null = null;
  readonly #observations: BlockObservation[] = [];
  readonly #Block: ReturnType<typeof blockClass>;
  #revision = 0;

  constructor(readonly bot: Bot) {
    this.#Block = blockClass(bot);
    bot.on("blockUpdate", this.#onBlockUpdate);
    bot.on("chunkColumnLoad", this.#onColumnChange);
    bot.on("chunkColumnUnload", this.#onColumnChange);
  }

  get revision(): number {
    return this.#revision;
  }

  blockAt(x: number, y: number, z: number): BlockObservation {
    const column = this.#column(x >> 4, z >> 4);
    if (!column) return UNLOADED;
    const sectionIndex = (y - column.minY) >> 4;
    if (sectionIndex < 0 || sectionIndex >= column.sections.length) return this.#observation(0);
    const section = (column.sections[sectionIndex] ??= new Uint16Array(SECTION_CELLS).fill(UNREAD));
    const index = cellIndex(x, y, z);
    let stateId = section[index]!;
    if (stateId === UNREAD) {
      CURSOR.x = x & 15;
      CURSOR.y = y;
      CURSOR.z = z & 15;
      stateId = column.source.getBlockStateId(CURSOR);
      section[index] = stateId;
    }
    return this.#observation(stateId);
  }

  subscribe(listener: (change: WorldChange) => void): () => void {
    this.#listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#listeners.delete(listener);
    };
  }

  close(): void {
    this.bot.off("blockUpdate", this.#onBlockUpdate);
    this.bot.off("chunkColumnLoad", this.#onColumnChange);
    this.bot.off("chunkColumnUnload", this.#onColumnChange);
    this.#listeners.clear();
    this.#columns.clear();
    this.#lastColumnKey = -1;
    this.#lastColumn = null;
  }

  #observation(stateId: number): BlockObservation {
    return (this.#observations[stateId] ??= observeMineflayerBlock(this.#Block.fromStateId(stateId, 0)));
  }

  #column(chunkX: number, chunkZ: number): CachedColumn | null {
    const key = columnKey(chunkX, chunkZ);
    if (key === this.#lastColumnKey) return this.#lastColumn;
    const cached = this.#columns.get(key) ?? this.#loadColumn(chunkX, chunkZ, key);
    this.#lastColumnKey = key;
    this.#lastColumn = cached;
    return cached;
  }

  #loadColumn(chunkX: number, chunkZ: number, key: number): CachedColumn | null {
    const world = this.bot.world as unknown as { getColumn(chunkX: number, chunkZ: number): PrismarineColumn | null };
    const source = world.getColumn(chunkX, chunkZ);
    if (!source) return null;
    const column: CachedColumn = {
      source,
      minY: source.minY,
      sections: new Array<Uint16Array | null>(source.worldHeight >> 4).fill(null),
    };
    this.#columns.set(key, column);
    return column;
  }

  #onBlockUpdate = (oldBlock: MineflayerBlock | null, newBlock: MineflayerBlock): void => {
    this.#revision += 1;
    const position = { x: newBlock.position.x, y: newBlock.position.y, z: newBlock.position.z };
    const column = this.#columns.get(columnKey(position.x >> 4, position.z >> 4));
    const section = column?.sections[(position.y - column.minY) >> 4];
    if (section) section[cellIndex(position.x, position.y, position.z)] = newBlock.stateId;
    const change = {
      position,
      before: oldBlock ? this.#observation(oldBlock.stateId) : UNLOADED,
      after: this.#observation(newBlock.stateId),
      worldRevision: this.#revision,
    };
    for (const listener of this.#listeners) listener(change);
  };

  #onColumnChange = (point: Vec3): void => {
    this.#columns.delete(columnKey(point.x >> 4, point.z >> 4));
    this.#lastColumnKey = -1;
    this.#lastColumn = null;
  };
}
