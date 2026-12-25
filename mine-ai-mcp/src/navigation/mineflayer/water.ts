import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { blockReader } from "./world.js";
import { waterOccupancy } from "../world/water.js";
import type { BlockPosition } from "../world/world.js";
import { admitsDive } from "../world/swimming.js";

export function canOccupyWater(bot: Bot, feet: BlockPosition): boolean {
  if (bot.blockAt(new Vec3(feet.x, feet.y, feet.z))?.name !== "water") return false;
  const read = blockReader(bot);
  const occupancy = waterOccupancy(read, feet.x, feet.y, feet.z);
  return occupancy === "submerged" ? admitsDive(read, feet, { origin: feet, airTicks: 300 }) : occupancy !== "unavailable";
}
