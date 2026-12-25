import { holdWaterPosition } from "../../steering/hold-water-position.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3, cellKey } from "../../../utils/index.js";
import { STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { isLiquidSource, sourceFeeding } from "../../../world/liquid.js";
import {
  countFormations,
  HORIZONTAL,
  isReplaceableForPlacement,
  pourAim,
  settledFormations,
  USE_RAY_REACH,
  type PourAim,
  type useItemAt,
} from "../../../world/index.js";
import type { BlockPosition } from "../../../utils/geometry.js";
import type { BreakBlockInPlace } from "../../execution/in-place-break.js";
import type { MovementPolicy } from "../../movements/policy.js";

export const CAST_REACH = 2;
const EXPOSING_BREAKS = 3;
const SCOOP_ATTEMPTS = 2;
const RECEDE_TIMEOUT_TICKS = 60;

export interface CastPhysics {
  readonly useItem: typeof useItemAt;
  readonly breakInPlace: BreakBlockInPlace;
  readonly movements: MovementPolicy;
  readonly signal?: AbortSignal;
}

export type CastOutcome =
  | {
      readonly kind: "cast";
      readonly landing: Vec3;
      readonly obsidianFormed: number;
      readonly waterRecovered: boolean;
    }
  | { readonly kind: "reposition"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

const eyeOf = (bot: Bot) => bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0);
const carried = (bot: Bot, name: string) => bot.inventory.items().find((item) => item.name === name) ?? null;

export function carriesWaterBucket(bot: Bot): boolean {
  return carried(bot, "water_bucket") !== null;
}

function castScore(bot: Bot, sources: ReadonlySet<string>, landing: Vec3): number | null {
  if (bot.blockAt(landing)?.name === "lava") return null;
  if (sources.has(cellKey(landing.offset(0, -1, 0)))) return 2;
  const reachesSource = HORIZONTAL.some((direction) => {
    const beside = landing.plus(direction);
    if (sources.has(cellKey(beside))) return true;
    return sources.has(cellKey(beside.offset(0, -1, 0))) && isReplaceableForPlacement(bot.blockAt(beside));
  });
  return reachesSource ? 1 : null;
}

function nearestSource(bot: Bot, sources: readonly BlockPosition[]): Vec3 | null {
  const eye = eyeOf(bot);
  return sources
    .map(asVec3)
    .reduce<Vec3 | null>(
      (closest, source) => (closest === null || eye.distanceTo(source) < eye.distanceTo(closest) ? source : closest),
      null,
    );
}

function firstSolidTowards(bot: Bot, source: Vec3): BlockPosition | null {
  const eye = eyeOf(bot);
  const toward = source.offset(0.5, 0.9, 0.5).minus(eye);
  const distance = toward.norm();
  if (distance > USE_RAY_REACH || distance < 0.01) return null;
  const hit = bot.world.raycast(eye, toward.scaled(1 / distance), distance);
  if (hit === null) return null;
  const position = Reflect.get(hit as object, "position") as Vec3 | undefined;
  const cell = (position ?? (hit as unknown as Vec3)).floored();
  const feet = bot.entity.position.floored();
  if (cell.x === feet.x && cell.y === feet.y - 1 && cell.z === feet.z) return null;
  return { x: cell.x, y: cell.y, z: cell.z };
}

async function scoopBack(bot: Bot, physics: CastPhysics, aim: PourAim): Promise<boolean> {
  for (let attempt = 0; attempt < SCOOP_ATTEMPTS; attempt += 1) {
    physics.signal?.throwIfAborted();
    if (carried(bot, "water_bucket")) return true;
    const bucket = carried(bot, "bucket");
    if (!bucket) return false;
    const use = await physics.useItem(bot, {
      item: bucket,
      lookAt: aim.lookAt,
      expectedInventoryGain: { item: "water_bucket", count: 1 },
      expectedCells: [{ position: aim.landing, matches: (block) => !isLiquidSource(bot, block, "water") }],
      ...(physics.signal && { signal: physics.signal }),
    });
    if (use.kind === "used") return true;
  }
  return carried(bot, "water_bucket") !== null;
}

async function recedePouredFlow(bot: Bot, sources: readonly BlockPosition[], signal?: AbortSignal): Promise<void> {
  const faces = [new Vec3(0, 1, 0), new Vec3(0, -1, 0), ...HORIZONTAL];
  const wet = () =>
    sources.some((source) =>
      faces.some((face) => {
        const cell = asVec3(source).plus(face);
        return bot.blockAt(cell)?.name === "water" && sourceFeeding(bot, cell, "water") === null;
      }),
    );
  for (let tick = 0; tick < RECEDE_TIMEOUT_TICKS && wet(); tick += 1) {
    await bot.waitForTicks(1);
    signal?.throwIfAborted();
  }
}

export async function castOntoPool(
  bot: Bot,
  physics: CastPhysics,
  sources: readonly BlockPosition[],
  options: { readonly openSightLine?: boolean } = {},
): Promise<CastOutcome> {
  const item = carried(bot, "water_bucket");
  if (!item) return { kind: "failed", reason: "the bucket holds no water" };
  const keys = new Set(sources.map(cellKey));
  const accepts = (landing: Vec3) => castScore(bot, keys, landing);

  let aim = pourAim(bot, accepts);
  const exposingBreaks = options.openSightLine === false ? 0 : EXPOSING_BREAKS;
  for (let opened = 0; aim === null && opened < exposingBreaks; opened += 1) {
    const source = nearestSource(bot, sources);
    const blocking = source === null ? null : firstSolidTowards(bot, source);
    if (blocking === null) break;
    const swing = await physics.breakInPlace({
      movements: physics.movements,
      position: blocking,
      ...(physics.signal && { signal: physics.signal }),
    });
    if (swing.status === "failed") {
      return {
        kind: "reposition",
        reason: `${cellKey(blocking)} is in the way and could not be opened: ${swing.reason}`,
      };
    }
    aim = pourAim(bot, accepts);
  }
  if (aim === null) return { kind: "reposition", reason: "no pour from here lands on the pool" };

  const releaseStance = holdWaterPosition(bot, physics.signal);
  try {
    const before = countFormations(bot, aim.landing);
    const use = await physics.useItem(bot, {
      item,
      lookAt: aim.lookAt,
      expectedCells: [{ position: aim.landing, matches: (block) => block.name === "water" }],
      expectedHeldItem: "bucket",
      ...(physics.signal && { signal: physics.signal }),
    });
    if (use.kind === "failed") return { kind: "failed", reason: use.error };
    const after = await settledFormations(bot, aim.landing, physics.signal);
    const waterRecovered = await scoopBack(bot, physics, aim);
    if (waterRecovered) await recedePouredFlow(bot, sources, physics.signal);
    return {
      kind: "cast",
      landing: aim.landing,
      obsidianFormed: Math.max(0, after.obsidian - before.obsidian),
      waterRecovered,
    };
  } finally {
    releaseStance();
  }
}
