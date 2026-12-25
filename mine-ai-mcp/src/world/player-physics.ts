import type { Position3 } from "../utils/index.js";

export const COAST_TICKS = 2;

export const PLAYER_HALF_WIDTH = 0.3;

export const AIR_COAST_TICKS = 10;

export function stoppingDistance(velocity: Position3): number {
  return Math.hypot(velocity.x, velocity.z) * COAST_TICKS;
}
