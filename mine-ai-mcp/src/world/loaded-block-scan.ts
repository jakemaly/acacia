import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

interface LocalBlockPosition {
  x: number;
  y: number;
  z: number;
}

interface LoadedChunkSection {
  readonly solidBlockCount: number;
  readonly palette?: readonly number[];
  readonly data: { readonly value?: number };
  get(position: LocalBlockPosition): number;
}

interface LoadedChunkColumn {
  readonly minY: number;
  readonly sections: readonly (LoadedChunkSection | undefined)[];
}

interface LoadedColumn {
  readonly chunkX: number | string;
  readonly chunkZ: number | string;
  readonly column: LoadedChunkColumn;
}

export interface LoadedBlockScan {
  readonly center: { readonly x: number; readonly y: number; readonly z: number };
  readonly radius?: number;
  readonly stateIds: ReadonlySet<number>;
  readonly limit: number;
}

interface SearchSection {
  readonly section: LoadedChunkSection;
  readonly origin: LocalBlockPosition;
  readonly distanceSquared: number;
  readonly order: number;
}

interface Candidate extends LocalBlockPosition {
  readonly distanceSquared: number;
  readonly order: number;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  return left.distanceSquared - right.distanceSquared || left.order - right.order;
}

function sectionAxisDistance(center: number, origin: number): number {
  return Math.max(origin - center, center - (origin + 15), 0);
}

function matchingSections(
  columns: readonly LoadedColumn[],
  center: LocalBlockPosition,
  radiusSquared: number,
  stateIds: ReadonlySet<number>,
): SearchSection[] {
  const sections: SearchSection[] = [];
  let order = 0;
  for (const loaded of columns) {
    const x = Number(loaded.chunkX) * 16;
    const z = Number(loaded.chunkZ) * 16;
    const dx = sectionAxisDistance(center.x, x);
    const dz = sectionAxisDistance(center.z, z);
    const horizontalDistanceSquared = dx * dx + dz * dz;
    for (let index = 0; index < loaded.column.sections.length; index += 1) {
      const sectionOrder = order++;
      const section = loaded.column.sections[index];
      if (!section || section.solidBlockCount === 0 || horizontalDistanceSquared > radiusSquared) continue;
      if (section.data.value !== undefined && !stateIds.has(section.data.value)) continue;
      if (section.palette && !section.palette.some((stateId) => stateIds.has(stateId))) continue;
      const y = loaded.column.minY + index * 16;
      const dy = sectionAxisDistance(center.y, y);
      sections.push({
        section,
        origin: { x, y, z },
        distanceSquared: horizontalDistanceSquared + dy * dy,
        order: sectionOrder,
      });
    }
  }
  return sections.sort((left, right) => left.distanceSquared - right.distanceSquared || left.order - right.order);
}

function retainCandidate(candidates: Candidate[], candidate: Candidate, limit: number): void {
  if (limit === Number.POSITIVE_INFINITY) {
    candidates.push(candidate);
    return;
  }
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareCandidates(candidates[middle]!, candidate) <= 0) low = middle + 1;
    else high = middle;
  }
  candidates.splice(low, 0, candidate);
  if (candidates.length > limit) candidates.pop();
}

export function findLoadedBlockPositions(bot: Bot, scan: LoadedBlockScan): readonly Vec3[] {
  if (scan.limit === 0 || scan.stateIds.size === 0) return [];
  const columns = bot.world.getColumns() as unknown as readonly LoadedColumn[];
  const center = new Vec3(scan.center.x, scan.center.y, scan.center.z).floored();
  const radiusSquared = scan.radius === undefined ? Number.POSITIVE_INFINITY : scan.radius * scan.radius;
  const candidates: Candidate[] = [];
  const local = { x: 0, y: 0, z: 0 };
  const sections = matchingSections(columns, center, radiusSquared, scan.stateIds);
  for (const { section, origin, distanceSquared: sectionDistance, order: sectionOrder } of sections) {
    if (candidates.length === scan.limit && sectionDistance > candidates[candidates.length - 1]!.distanceSquared) break;
    const singleValue = section.data.value;
    for (local.y = 0; local.y < 16; local.y += 1) {
      const y = origin.y + local.y;
      const dy = y - center.y;
      for (local.z = 0; local.z < 16; local.z += 1) {
        const z = origin.z + local.z;
        const dz = z - center.z;
        for (local.x = 0; local.x < 16; local.x += 1) {
          const x = origin.x + local.x;
          const dx = x - center.x;
          const horizontalDistanceSquared = dx * dx + dz * dz;
          if (horizontalDistanceSquared > radiusSquared) continue;
          const distanceSquared = horizontalDistanceSquared + dy * dy;
          const order = sectionOrder * 4096 + local.y * 256 + local.z * 16 + local.x;
          const worst = candidates[candidates.length - 1];
          if (candidates.length === scan.limit && worst &&
            (distanceSquared > worst.distanceSquared || (distanceSquared === worst.distanceSquared && order >= worst.order))) continue;
          if (singleValue === undefined && !scan.stateIds.has(section.get(local))) continue;
          retainCandidate(candidates, { x, y, z, distanceSquared, order }, scan.limit);
        }
      }
    }
  }
  if (scan.limit === Number.POSITIVE_INFINITY) candidates.sort(compareCandidates);
  return candidates.map(({ x, y, z }) => new Vec3(x, y, z));
}

export async function summarizeLoadedBlocks(
  bot: Bot,
  scan: Pick<LoadedBlockScan, "center" | "stateIds" | "limit">,
  signal?: AbortSignal,
): Promise<{ count: number; positions: readonly Vec3[] }> {
  signal?.throwIfAborted();
  if (scan.stateIds.size === 0) return { count: 0, positions: [] };
  const columns = bot.world.getColumns() as unknown as readonly LoadedColumn[];
  const center = new Vec3(scan.center.x, scan.center.y, scan.center.z).floored();
  const sections = matchingSections(columns, center, Number.POSITIVE_INFINITY, scan.stateIds);
  const candidates: Candidate[] = [];
  let count = 0;
  const local = { x: 0, y: 0, z: 0 };
  for (let index = 0; index < sections.length; index++) {
    if (index % 4 === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    const { section, origin, distanceSquared: sectionDistance, order: sectionOrder } = sections[index]!;
    const singleValue = section.data.value;
    const nearestPossible = scan.limit > 0 &&
      (candidates.length < scan.limit || sectionDistance <= candidates[candidates.length - 1]!.distanceSquared);
    if (singleValue !== undefined && !nearestPossible) {
      count += 4096;
      continue;
    }
    for (local.y = 0; local.y < 16; local.y++) {
      const y = origin.y + local.y;
      for (local.z = 0; local.z < 16; local.z++) {
        const z = origin.z + local.z;
        for (local.x = 0; local.x < 16; local.x++) {
          if (singleValue === undefined && !scan.stateIds.has(section.get(local))) continue;
          count++;
          if (!nearestPossible) continue;
          const x = origin.x + local.x;
          const distanceSquared = (x - center.x) ** 2 + (y - center.y) ** 2 + (z - center.z) ** 2;
          const order = sectionOrder * 4096 + local.y * 256 + local.z * 16 + local.x;
          const worst = candidates[candidates.length - 1];
          if (candidates.length === scan.limit && worst &&
            (distanceSquared > worst.distanceSquared || (distanceSquared === worst.distanceSquared && order >= worst.order))) continue;
          retainCandidate(candidates, { x, y, z, distanceSquared, order }, scan.limit);
        }
      }
    }
  }
  return { count, positions: candidates.map(({ x, y, z }) => new Vec3(x, y, z)) };
}
