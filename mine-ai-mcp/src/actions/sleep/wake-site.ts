import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { WorldBlock } from "../../world/index.js";

const directions: Record<string, Vec3> = {
  north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1),
  east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0),
};

export function portalSafeWakeSite(bot: Bot, foot: Vec3, head: Vec3): boolean {
  for (const half of [foot, head]) {
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = -1; y <= 2; y++) {
      const block = bot.blockAt(half.offset(x, y, z));
      if (!block || block.name === "nether_portal" || block.name === "end_portal") return false;
    }
  }
  return true;
}

export function portalSafeBed(bot: Bot, bed: WorldBlock): boolean {
  const properties = bed.getProperties();
  const direction = directions[String(properties.facing)];
  const part = properties.part;
  if (!direction || (part !== "head" && part !== "foot")) return false;
  const head = part === "head" ? bed.position : bed.position.plus(direction);
  const foot = part === "foot" ? bed.position : bed.position.minus(direction);
  return portalSafeWakeSite(bot, foot, head);
}
