import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { BlockPosition, Position3 } from "../utils/geometry.js";

type ObservedEntity = Parameters<Bot["attack"]>[0];

export function entityMetadata(bot: Bot, entity: ObservedEntity, key: string): unknown {
  const index = bot.registry.entitiesByName[entity.name ?? ""]?.metadataKeys?.indexOf(key) ?? -1;
  return index < 0 ? undefined : entity.metadata[index];
}

export function dragonPhase(bot: Bot, dragon: ObservedEntity): number | null {
  const phase = entityMetadata(bot, dragon, "phase");
  return typeof phase === "number" ? phase : null;
}

export function entityHealth(bot: Bot, entity: ObservedEntity): number | null {
  const health = entityMetadata(bot, entity, "health");
  return typeof health === "number" ? health : null;
}

export function isDragonPerched(phase: number | null): boolean {
  return phase === 5 || phase === 6 || phase === 7;
}

export function isDragonLanding(phase: number | null): boolean {
  return phase === 2 || phase === 3;
}

export const dragonTakeoffPhase = 4;

const landingCenters = new WeakMap<Bot, { dimension: string; position: Vec3 }>();
const landingProbes = new WeakMap<Bot, { dimension: string; nextColumn: number; nextSearch: number }>();
const fountainRim = [[3, 0], [-3, 0], [0, 3], [0, -3]] as const;

export function observedDragonLandingCenter(bot: Bot): Vec3 | null {
  const fountainAt = (base: Vec3) =>
    [0, 1, 2, 3].every(y => bot.blockAt(base.offset(0, y, 0))?.name === "bedrock") &&
    fountainRim.every(([x, z]) => bot.blockAt(base.offset(x, 0, z))?.name === "bedrock");
  const dimension = bot.game.dimension, cached = landingCenters.get(bot);
  if (cached?.dimension === dimension &&
      fountainAt(cached.position.offset(-0.5, -4, -0.5)))
    return cached.position.clone();
  landingCenters.delete(bot);
  const remember = (base: Vec3) => {
    const position = base.offset(0.5, 4, 0.5);
    landingCenters.set(bot, { dimension, position });
    return position.clone();
  };
  const last = landingProbes.get(bot);
  const probe = last?.dimension === dimension ? last : { dimension, nextColumn: 0, nextSearch: 0 };
  if (probe !== last) landingProbes.set(bot, probe);
  const now = performance.now();
  if (now >= probe.nextColumn && dimension?.replace(/^minecraft:/, "") === "the_end") {
    const { minY = 0, height = 256 } = bot.game as Bot["game"] & { minY?: number; height?: number };
    const origin = new Vec3(0, minY + Math.floor(height / 2), 0);
    if (bot.blockAt(origin) && fountainRim.every(([x, z]) => bot.blockAt(origin.offset(x, 0, z)))) {
      probe.nextColumn = now + 250;
      for (let y = minY + height - 4; y >= minY; y--) {
        const base = new Vec3(0, y, 0);
        if (fountainAt(base)) return remember(base);
      }
    }
  }
  if (now < probe.nextSearch) return null;
  probe.nextSearch = now + 2_000;
  const bedrock = bot.registry.blocksByName.bedrock;
  if (!bedrock) return null;
  for (const base of bot.findBlocks({ matching: bedrock.id, maxDistance: 128, count: 128 }))
    if (fountainAt(base)) return remember(base);
  return null;
}

export function predictedLandingHeadPosition(bot: Bot, dragon: ObservedEntity): Vec3 | null {
  if (!isDragonLanding(dragonPhase(bot, dragon))) return null;
  return observedDragonLandingCenter(bot)?.offset(Math.sin(dragon.yaw) * 6.5, -1, Math.cos(dragon.yaw) * 6.5) ?? null;
}

export function perchAttackCell(head: Position3): BlockPosition {
  return { x: Math.floor(head.x), y: Math.ceil(head.y) - 4, z: Math.floor(head.z) };
}

export function perchedDragonHeadPosition(bot: Bot, dragon: ObservedEntity): Vec3 | null {
  if (!isDragonPerched(dragonPhase(bot, dragon))) return null;
  return dragon.position.offset(Math.sin(dragon.yaw) * 6.5, -1, Math.cos(dragon.yaw) * 6.5);
}

export function trackDragonBedHead(bot: Bot, dragon: ObservedEntity) {
  const history: { y: number; yaw: number }[] = [];
  const record = () => {
    history.unshift({ y: dragon.position.y, yaw: dragon.yaw });
    if (history.length > 11) history.pop();
  };
  record();
  bot.on("physicsTick", record);
  const sample = (ticksAgo: number) => history[Math.min(ticksAgo, history.length - 1)]!;
  return {
    position(): Vec3 | null {
      const phase = dragonPhase(bot, dragon);
      const sitting = isDragonPerched(phase);
      if (!sitting && phase !== dragonTakeoffPhase && !isDragonLanding(phase)) return null;
      const { position, yaw } = dragon;
      const tilt = (sample(5).y - sample(10).y) * Math.PI / 18;
      const turnSampleTicks = 3;
      const delta = yaw - sample(turnSampleTicks).yaw;
      const yawDegreesPerTick = Math.atan2(Math.sin(delta), Math.cos(delta)) * 180 / Math.PI / turnSampleTicks;
      const turn = yawDegreesPerTick * 0.1;
      const forward = yaw - (sitting ? 0 : turn);
      const reach = 6.5 * Math.cos(tilt);
      const height = sitting ? -1 : sample(5).y - position.y;
      return position.offset(Math.sin(forward) * reach, height + 6.5 * Math.sin(tilt) + 0.5,
        Math.cos(forward) * reach);
    },
    dispose() {
      bot.off("physicsTick", record);
    },
  };
}

export function perchedDragonHead(bot: Bot, dragon: ObservedEntity): ObservedEntity | null {
  const position = perchedDragonHeadPosition(bot, dragon);
  if (position === null) return null;
  const head: ObservedEntity = Object.assign(Object.create(Object.getPrototypeOf(dragon)), dragon);
  head.id = dragon.id + 1;
  head.name = "ender_dragon_head";
  head.width = 1;
  head.height = 1;
  head.position = position;
  head.isValid = dragon.isValid;
  return head;
}

export function perchedDragonBodyParts(bot: Bot, dragon: ObservedEntity): ObservedEntity[] {
  if (!isDragonPerched(dragonPhase(bot, dragon))) return [];
  const forwardX = Math.sin(dragon.yaw), forwardZ = Math.cos(dragon.yaw);
  const parts = [
    { name: "neck", id: 2, width: 3, height: 3, position: dragon.position.offset(forwardX * 5.5, -1, forwardZ * 5.5) },
    { name: "body", id: 3, width: 5, height: 3, position: dragon.position.offset(forwardX * 0.5, 0, forwardZ * 0.5) },
    ...[-1, 1].map((side, index) => ({ name: `wing${index + 1}`, id: 7 + index, width: 4, height: 2,
      position: dragon.position.offset(Math.cos(dragon.yaw) * 4.5 * side, 2, -Math.sin(dragon.yaw) * 4.5 * side) })),
  ];
  return parts.map(part => Object.assign(Object.create(Object.getPrototypeOf(dragon)), dragon, part,
    { id: dragon.id + part.id, name: `ender_dragon_${part.name}` }));
}
