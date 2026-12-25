import { meleeDistance, waitingForDescendingCube, MELEE_RANGE } from "./reach.js";
import type { Bot } from "mineflayer";
import { meleeImminent } from "./observations.js";

type Entity = Parameters<Bot["attack"]>[0];

const SPECIAL_ATTACKS = new Set([
  "skeleton",
  "stray",
  "bogged",
  "pillager",
  "blaze",
  "ghast",
  "witch",
  "guardian",
  "elder_guardian",
  "shulker",
  "evoker",
  "ender_dragon",
  "wither",
  "creeper",
  "phantom",
  "vex",
  "enderman",
]);

export function defendsOnContact(entity: Entity): boolean {
  return (
    !SPECIAL_ATTACKS.has(entity.name ?? "") && entity.heldItem?.name !== "bow" && entity.heldItem?.name !== "crossbow"
  );
}

const tracks = new WeakMap<object, { readonly x: number; readonly z: number; readonly at: number }[]>();
const CLOSING_WINDOW_MS = 500;
const CLOSING_BLOCKS = 0.1;

function closing(bot: Bot, entity: Entity, now: number): boolean {
  const track = tracks.get(entity) ?? [];
  track.push({ x: entity.position.x, z: entity.position.z, at: now });
  while (track.length > 1 && now - track[0]!.at > CLOSING_WINDOW_MS) track.shift();
  tracks.set(entity, track);
  const { x, z } = bot.entity.position;
  const first = track[0]!;
  return (
    Math.hypot(first.x - x, first.z - z) - Math.hypot(entity.position.x - x, entity.position.z - z) > CLOSING_BLOCKS
  );
}

export function inDefensiveContact(bot: Bot, entity: Entity, now = performance.now()): boolean {
  const tracked = closing(bot, entity, now);
  return (
    meleeDistance(bot, entity) <= MELEE_RANGE ||
    waitingForDescendingCube(bot, entity) ||
    (tracked && meleeImminent(bot, entity))
  );
}
