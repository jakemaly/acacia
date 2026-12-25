import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isHeadPassable, isPassable, isSafeSupport, type WorldView } from "../../navigation/index.js";
import { isStandableTop } from "../../navigation/world/block-geometry.js";
import { cellIntersectsBody } from "../../utils/geometry.js";
import { advancingLavaAt } from "../../world/lava-flow.js";
import { isBurning, isInFire, isInLava } from "../perception/body.js";

import type { FireEscapeReason } from "../policy/environment.js";
export interface FireEscapeDeparture {
  readonly position: Vec3;
  readonly inLava: boolean;
}

export function fireEscapeDeparture(bot: Bot): FireEscapeDeparture {
  return { position: bot.entity.position.clone(), inLava: isInLava(bot) };
}

export function clearFireEscape(
  bot: Bot,
  world: WorldView,
  target: Vec3,
  departure: FireEscapeDeparture = fireEscapeDeparture(bot),
  start: Vec3 = bot.entity.position,
): boolean {
  const { inLava } = departure;
  const body = { position: departure.position, width: bot.entity.width ?? 0.6, height: bot.entity.height ?? 1.8 };
  const radius = body.width / 2;
  const distance = start.distanceTo(target);
  const steps = Math.max(1, Math.ceil(distance / 0.25));
  const destination = world.blockAt(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z));
  const swimming = destination.kind === "loaded" && destination.traits.liquid === "water";
  for (let step = 0; step <= steps; step++) {
    const p = start.plus(target.minus(start).scaled(step / steps));
    const needsStandingFloor = step === steps && !swimming;
    for (const x of [Math.floor(p.x - radius + 0.001), Math.floor(p.x + radius - 0.001)])
      for (const z of [Math.floor(p.z - radius + 0.001), Math.floor(p.z + radius - 0.001)]) {
        const floor = world.blockAt(x, Math.floor(p.y - 1), z);
        const supported = isSafeSupport(floor) && (!needsStandingFloor || isStandableTop(floor));
        const swimmable = !needsStandingFloor && floor.kind === "loaded" &&
          (floor.traits.liquid === "water" || (step < steps && inLava && floor.traits.liquid === "lava"));
        if (!supported && !swimmable) return false;
        for (let y = Math.floor(p.y); y <= Math.floor(p.y + body.height - 0.001); y++) {
          const block = world.blockAt(x, y, z);
          if (block.kind !== "loaded") return false;
          if (!block.traits.damaging || (step < steps && inLava && block.traits.liquid === "lava")) continue;
          if (
            step < steps &&
            block.collisionShapes.length === 0 &&
            block.traits.liquid === null &&
            cellIntersectsBody({ x, y, z }, body)
          )
            continue;
          return false;
        }
        for (const y of [
          Math.floor(Math.max(start.y, target.y) + 0.1),
          Math.floor(Math.max(start.y, target.y) + 1.7),
        ]) {
          const block = world.blockAt(x, y, z);
          if (block.kind !== "loaded") return false;
          if (isPassable(block) && isHeadPassable(block)) continue;
          if (step < steps && inLava && block.traits.liquid === "lava") continue;
          if (
            step < steps &&
            block.traits.damaging &&
            block.collisionShapes.length === 0 &&
            block.traits.liquid === null &&
            cellIntersectsBody({ x, y, z }, body)
          )
            continue;
          return false;
        }
      }
  }
  return true;
}

export const FIRE_ESCAPE_RADIUS = 4;

export function nearbyFireEscape(bot: Bot, world: WorldView, reason: FireEscapeReason = "contact"): Vec3 | null {
  const origin = bot.entity.position.floored();
  const needsDryEscape = reason === "advancing_lava" || isInLava(bot) || isInFire(bot);
  const water: Vec3[] = [];
  const dry: Vec3[] = [];
  for (let dx = -FIRE_ESCAPE_RADIUS; dx <= FIRE_ESCAPE_RADIUS; dx++)
    for (let dz = -FIRE_ESCAPE_RADIUS; dz <= FIRE_ESCAPE_RADIUS; dz++)
      for (let dy = -1; dy <= 1; dy++) {
        const cell = origin.offset(dx, dy, dz);
        const feet = world.blockAt(cell.x, cell.y, cell.z);
        const head = world.blockAt(cell.x, cell.y + 1, cell.z);
        const floor = world.blockAt(cell.x, cell.y - 1, cell.z);
        if (feet.kind !== "loaded" || !isHeadPassable(head)) continue;
        const point = cell.offset(0.5, 0, 0.5);
        if (reason === "advancing_lava" && advancingLavaAt(bot, point)) continue;
        if (feet.traits.liquid === "water") water.push(point);
        else if (needsDryEscape && isPassable(feet) && isSafeSupport(floor) && isStandableTop(floor)) dry.push(point);
      }
  const nearest = (a: Vec3, b: Vec3) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position);
  const swim = water.sort(nearest).find((point) => clearFireEscape(bot, world, point));
  if (swim) return swim;
  const banks = dry.sort(nearest).filter((point) => clearFireEscape(bot, world, point));
  const bank = banks[0];
  if (!bank || !(isInLava(bot) || isInFire(bot) || isBurning(bot))) return bank ?? null;
  const reach = bank.distanceTo(bot.entity.position) + WATER_BANK_PREFERENCE;
  const toWater = (from: Vec3) =>
    water.some((point) => clearFireEscape(bot, world, point, { position: from, inLava: false }, from));
  return banks.find((point) => point.distanceTo(bot.entity.position) <= reach && toWater(point)) ?? bank;
}

const WATER_BANK_PREFERENCE = 0.5;

const LAVA_SHORE_RADIUS = 8;

export function lavaShore(bot: Bot, world: WorldView): Vec3 | null {
  const surface = bot.entity.position.floored();
  const liquidAt = (x: number, y: number, z: number) => {
    const block = world.blockAt(x, y, z);
    return block.kind === "loaded" && block.traits.liquid === "lava";
  };
  while (liquidAt(surface.x, surface.y + 1, surface.z)) surface.y += 1;
  let nearest: Vec3 | null = null;
  let nearestDistance = Infinity;
  for (let dx = -LAVA_SHORE_RADIUS; dx <= LAVA_SHORE_RADIUS; dx++)
    for (let dz = -LAVA_SHORE_RADIUS; dz <= LAVA_SHORE_RADIUS; dz++)
      for (const dy of [0, 1]) {
        const bank = surface.offset(dx + 0.5, dy, dz + 0.5);
        const distance = Math.hypot(bank.x - bot.entity.position.x, bank.z - bot.entity.position.z) + dy / 2;
        if (distance >= nearestDistance) continue;
        const x = surface.x + dx;
        const y = surface.y + dy;
        const z = surface.z + dz;
        const feet = world.blockAt(x, y, z);
        const floor = world.blockAt(x, y - 1, z);
        if (feet.kind !== "loaded" || feet.traits.damaging || feet.traits.liquid !== null) continue;
        if (!isPassable(feet) || !isHeadPassable(world.blockAt(x, y + 1, z))) continue;
        if (!isSafeSupport(floor) || !isStandableTop(floor)) continue;
        nearest = bank;
        nearestDistance = distance;
      }
  return nearest;
}
