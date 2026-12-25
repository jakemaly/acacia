import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { cellIntersectsPlayerBody } from "../../utils/index.js";
import { placeBlock, findPlacementSupport, occupiedCell } from "./placement.js";
import { chestOpeningObstruction } from "../chest-clearance.js";
import { type WorldBlock, isAir, isDryPlacementSite, supportsFlatPlacement } from "../block-classification.js";

const NEARBY_PLACEMENT_REACH = 4;
const SEARCH_HEIGHTS = [0, -1, 1, 2] as const;

export type NearbyPlacement =
  | { readonly kind: "placed"; readonly position: Vec3; readonly block: WorldBlock }
  | { readonly kind: "no_item" }
  | { readonly kind: "no_cell" }
  | { readonly kind: "failed"; readonly position: Vec3; readonly error: string };

interface PlacementCell {
  readonly position: Vec3;
  readonly support: NonNullable<ReturnType<Bot["blockAt"]>>;
  readonly face: Vec3;
}

export function chooseCell(bot: Bot, itemName: string, maxRadius: number): PlacementCell | null {
  const feet = bot.entity.position.floored();
  let chosen: { readonly cell: PlacementCell; readonly distance: number; readonly onFloor: boolean; readonly clear: boolean } | null = null;
  for (let dx = -maxRadius; dx <= maxRadius; dx += 1) {
    for (let dz = -maxRadius; dz <= maxRadius; dz += 1) {
      for (const dy of SEARCH_HEIGHTS) {
        const position = feet.offset(dx, dy, dz);
        const distance = position.distanceTo(feet);
        if (distance > NEARBY_PLACEMENT_REACH || cellIntersectsPlayerBody(position, bot.entity.position)) continue;
        const target = bot.blockAt(position);
        if (!isDryPlacementSite(target)) continue;
        const clear = isAir(target);
        if (chestOpeningObstruction(bot, itemName, position)) continue;
        if (occupiedCell(bot, position)) continue;
        const placement = findPlacementSupport(bot, position, supportsFlatPlacement);
        if (placement) {
          const { support, face } = placement;
          const onFloor = face.y === 1;
          const better =
            chosen === null ||
            (clear && !chosen.clear) ||
            (clear === chosen.clear && (
              distance < chosen.distance - 1e-9 ||
              (Math.abs(distance - chosen.distance) < 1e-9 && onFloor && !chosen.onFloor)
            ));
          if (better) chosen = { cell: { position, support, face }, distance, onFloor, clear };
        }
      }
    }
  }
  return chosen?.cell ?? null;
}

export async function placeCarriedBlockNearby(
  bot: Bot,
  itemName: string,
  options: { readonly maxRadius?: number; readonly signal?: AbortSignal } = {},
): Promise<NearbyPlacement> {
  const item = bot.inventory.items().find((candidate) => candidate.name === itemName);
  if (!item) return { kind: "no_item" };
  const cell = chooseCell(bot, itemName, options.maxRadius ?? 3);
  if (!cell) return { kind: "no_cell" };
  const result = await placeBlock(bot, {
    item,
    support: cell.support,
    face: cell.face,
    expectedCells: [cell.position],
    matches: (block) => block.name === itemName,
    signal: options.signal,
  });
  if (result.kind === "placed") return { kind: "placed", position: cell.position, block: result.block };
  return { kind: "failed", position: cell.position, error: result.error };
}
