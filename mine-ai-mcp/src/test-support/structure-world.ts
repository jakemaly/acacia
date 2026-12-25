import { Vec3 } from "vec3";
import type { BuildRequest } from "../navigation/processes/building/build-process.js";
import { botFixture } from "./bot.js";
import { observation } from "./navigation.js";

const key = (position: { x: number; y: number; z: number }) => `${position.x},${position.y},${position.z}`;

export interface StructureWorldOptions {
  readonly feet?: Vec3;
  readonly carried?: Record<string, number>;
  readonly loadedRadius?: number;
}

export type StructurePhysics = Pick<BuildRequest, "movements" | "route" | "breakInPlace" | "canSeeDig" | "place">;

export function structureWorld(options: StructureWorldOptions = {}) {
  const blocks = new Map<string, { name: string; boundingBox: "block" | "empty"; position: Vec3 }>();
  const put = (position: Vec3, name: string) =>
    blocks.set(key(position), { name, boundingBox: name === "air" ? "empty" : "block", position });
  for (let x = -6; x <= 40; x += 1) for (let z = -6; z <= 6; z += 1) put(new Vec3(x, 63, z), "stone");
  const carried = new Map(Object.entries(options.carried ?? { cobblestone: 64, obsidian: 14 }));
  const bot = botFixture(
    { position: (options.feet ?? new Vec3(0, 64, 0)).offset(0.5, 0, 0.5) },
    {
      blockAt: (at: Vec3) => {
        if (options.loadedRadius !== undefined && at.distanceTo(bot.entity.position) > options.loadedRadius) return null;
        return blocks.get(key(at)) ?? { name: "air", boundingBox: "empty" as const, position: at };
      },
    },
  );
  bot.inventory.items = () =>
    [...carried].filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) as never;
  const placements: string[] = [];
  const routes: string[] = [];
  const protectedSets: ReadonlySet<number>[] = [];
  const physics: StructurePhysics = {
    canSeeDig: () => true,
    movements: (protectedCells) => {
      protectedSets.push(protectedCells);
      return {} as never;
    },
    route: async ({ goal, onArrival }) => {
      for (let legs = 0; legs < 64; legs += 1) {
        const resolved = goal.resolve(observation());
        if (resolved.kind !== "active") return { status: "stopped", reason: resolved.observation, elapsedMs: 0 };
        const target = /(-?\d+),(-?\d+),(-?\d+)/.exec(resolved.revision)!;
        routes.push(resolved.revision);
        bot.entity.position = new Vec3(Number(target[1]) - 2 + 0.5, 64, Number(target[3]) + 0.5);
        const decision = onArrival ? await onArrival({ signal: undefined } as never) : { kind: "completed" };
        if (decision.kind === "completed") return { status: "completed", elapsedMs: 0 };
      }
      return { status: "stopped", reason: "the fake route ran out of legs", elapsedMs: 0 };
    },
    breakInPlace: async ({ position }) => {
      put(new Vec3(position.x, position.y, position.z), "air");
      return { status: "broken" };
    },
    place: async (placement) => {
      const cell = placement.expectedCells[0];
      placements.push(key(cell));
      put(new Vec3(cell.x, cell.y, cell.z), placement.item.name);
      carried.set(placement.item.name, (carried.get(placement.item.name) ?? 0) - 1);
      return { kind: "placed", block: blocks.get(key(cell)) as never };
    },
  };
  return { bot, blocks, put, physics, placements, routes, protectedSets };
}
