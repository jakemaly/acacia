import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { NO_OBSTACLE, obstaclesOf, worldViewRaycaster } from "../../navigation/world/line-of-sight.js";
import { asVec3, type BlockPosition, type CollisionBox } from "../../utils/geometry.js";
import { blockClass } from "../../world/block-class.js";
import { isAir } from "../../world/block-classification.js";
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import { observedDragonLandingCenter } from "../../world/end-fight.js";
import { carriedCount } from "../../world/watchers/inventory-count.js";
import { observedStandingCell } from "../navigate/navigate.js";
import { isBedBlock } from "../sleep/bed-placement.js";
import { bedAim, blastResistant, protectedBedBlast } from "./dragon-bed-geometry.js";

type BuildCell = BlockPosition & { block_name: "air" | "obsidian" };
type Block = ReturnType<Bot["blockAt"]>;
type ReadBlock = (position: Vec3) => Block;

export interface DragonBedStation {
  head: BlockPosition;
  foot: BlockPosition;
  stance: BlockPosition;
  approach: BlockPosition;
  build: { blocks: BuildCell[]; remove_wrong_blocks: true };
  obsidian: number;
}

type StationPlan = { kind: "planned"; station: DragonBedStation } | { kind: "blocked"; reason: string };

const rotations = [
  (x: number, z: number) => [x, z],
  (x: number, z: number) => [-z, x],
  (x: number, z: number) => [-x, -z],
  (x: number, z: number) => [z, -x],
] as const;

const mattress: readonly CollisionBox[] = [{ minX: 0, minY: 0.1875, minZ: 0, maxX: 1, maxY: 0.5625, maxZ: 1 }];
const bedFacings = ["south", "west", "north", "east"];
const key = (point: BlockPosition) => `${point.x},${point.y},${point.z}`;
const xyz = ({ x, y, z }: Vec3): BlockPosition => ({ x, y, z });

function layout(base: Vec3, rotation: number) {
  const offset = (x: number, y: number, z: number) => {
    const [rotatedX, rotatedZ] = rotations[rotation]!(x, z);
    return base.offset(rotatedX!, y, rotatedZ!);
  };
  const head = offset(1, 7, 0), foot = offset(1, 7, -1), stance = offset(4, 2, -1);
  const floor: Vec3[] = [], clearance: Vec3[] = [], edge: Vec3[] = [];
  for (const x of [3, 4, 5]) for (const z of [-2, -1, 0]) {
    floor.push(offset(x, 1, z));
    clearance.push(offset(x, 2, z), offset(x, 3, z));
  }
  for (const z of [-2, -1, 0]) edge.push(offset(6, 2, z));
  for (const x of [3, 4, 5]) edge.push(offset(x, 2, -3), offset(x, 2, 1));
  for (const x of [2, 3, 4]) for (const y of [4, 5, 6, 7]) clearance.push(offset(x, y, -1));
  const riser = [3, 4, 5, 6].map(y => offset(1, y, 0));
  const supports = [...floor, ...riser, offset(1, 6, -1), offset(2, 6, 0)];
  return { head, foot, stance, supports, clearance, edge, facing: bedFacings[rotation]! };
}

function isOrientedBed(read: ReadBlock, head: Vec3, foot: Vec3, facing: string): boolean {
  const top = read(head), bottom = read(foot);
  if (!top || !bottom || top.name !== bottom.name || !isBedBlock(top.name)) return false;
  const from = bottom.getProperties(), to = top.getProperties();
  return from.part === "foot" && to.part === "head" && from.facing === facing && to.facing === facing;
}

function stationRaycaster(read: ReadBlock, head: Vec3, foot: Vec3, bedShapes: readonly CollisionBox[]) {
  return worldViewRaycaster((x, y, z) => {
    const position = new Vec3(x, y, z);
    if (position.equals(foot) || position.equals(head)) return bedShapes;
    const block = read(position);
    return block ? obstaclesOf(observeMineflayerBlock(block)) : null;
  });
}

function clearBedGeometry(read: ReadBlock, station: Pick<DragonBedStation, "head" | "foot" | "stance">): boolean {
  const stance = asVec3(station.stance), head = asVec3(station.head), foot = asVec3(station.foot);
  const feet = stance.offset(0.5, 0, 0.5);
  const blast = head.offset(0.5, 0.5, 0.5);
  if (!blastResistant(read(stance.offset(0, -1, 0))) ||
      !blastResistant(read(foot.offset(0, -1, 0))) ||
      !blastResistant(read(head.offset(0, -1, 0)))) return false;
  if (!protectedBedBlast({ world: stationRaycaster(read, head, foot, NO_OBSTACLE), blockAt: read }, feet, blast)) return false;
  const world = stationRaycaster(read, head, foot, mattress);
  const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
  return Boolean(bedAim(world, eye, foot, mattress) || bedAim(world, eye, head, mattress));
}

export function planDragonBedStation(bot: Bot): StationPlan {
  const fountain = observedDragonLandingCenter(bot);
  if (!fountain) return { kind: "blocked", reason: "Approach until the intact bedrock fountain and rim are loaded." };
  const base = fountain.floored().offset(0, -4, 0);
  const blockAt: ReadBlock = position => bot.blockAt(position);
  const block = blockClass(bot);
  const air = block.fromStateId(bot.registry.blocksByName.air!.defaultState, 0);
  const obsidian = block.fromStateId(bot.registry.blocksByName.obsidian!.defaultState, 0);
  const alternatives: { station: DragonBedStation; cost: number }[] = [];
  const stock = carriedCount(bot, "obsidian");
  let cheapest = Infinity;
  for (const rotation of rotations.keys()) {
    const { head, foot, stance, supports, clearance, edge, facing } = layout(base, rotation);
    const approach = edge.flatMap(cell => [-1, 0, 1].map(dy => cell.offset(0, dy, 0)))
      .filter(cell => observedStandingCell(bot, cell))
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
    if (!approach) continue;
    const blocks: BuildCell[] = [];
    let needed = 0, excavation = 0;
    const replace = (position: Vec3, block_name: BuildCell["block_name"]) => {
      const existing = blockAt(position);
      if (!existing) return false;
      if (block_name === "obsidian" && blastResistant(existing)) return true;
      if (!isAir(existing) && existing.name !== "end_stone" && existing.name !== "fire") return false;
      if (block_name === "obsidian") ++needed;
      if (existing.name === "end_stone") ++excavation;
      blocks.push({ ...xyz(position), block_name });
      return true;
    };
    if (!(supports.every(position => replace(position, "obsidian")) && clearance.every(position => replace(position, "air")))) continue;
    if (!isOrientedBed(blockAt, head, foot, facing) && !(replace(head, "air") && replace(foot, "air"))) continue;
    const overlay = new Map(blocks.map(cell => [key(cell), cell.block_name === "obsidian" ? obsidian : air]));
    const station: DragonBedStation = { head: xyz(head), foot: xyz(foot), stance: xyz(stance), approach: xyz(approach),
      build: { blocks, remove_wrong_blocks: true }, obsidian: needed };
    if (!clearBedGeometry(position => overlay.get(key(position)) ?? blockAt(position), station)) continue;
    cheapest = Math.min(cheapest, needed);
    if (needed > stock) continue;
    alternatives.push({ station, cost: approach.distanceTo(bot.entity.position) + needed + excavation * 2 });
  }
  const selected = alternatives.sort((a, b) => a.cost - b.cost)[0]?.station;
  if (selected) return { kind: "planned", station: selected };
  return { kind: "blocked", reason: Number.isFinite(cheapest) ?
    `The cheapest supported bed station needs ${cheapest} obsidian; ${stock} carried.` :
    "No fountain side has loaded one-step access, safe diggable terrain, a protected floor and a reachable bed face." };
}

export function verifyDragonBedStation(bot: Bot, station: DragonBedStation): string | null {
  for (const cell of station.build.blocks) {
    const loaded = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (!(cell.block_name === "air" ? isAir(loaded) : blastResistant(loaded)))
      return `Bed station cell ${cell.x}, ${cell.y}, ${cell.z} does not hold verified ${cell.block_name}.`;
  }
  if (!observedStandingCell(bot, asVec3(station.approach)) || !observedStandingCell(bot, asVec3(station.stance)))
    return "The bed station lost its dry approach or grounded stance.";
  return clearBedGeometry(position => bot.blockAt(position), station) ? null :
    "The bed station lost blast cover, durable footing, or a clear bed face within reach.";
}
