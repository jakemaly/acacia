import { HEAD_TURN_LEAD_TICKS, type observeProjectileDefence } from "./shield-facing.js";
import { SHIELD_READY_TICKS } from "../perception/combat/observations.js";

export function assessBowWindow(
  defence: ReturnType<typeof observeProjectileDefence>,
  remainingDrawTicks: number,
  { uncertainVolley = false, firstBlazeShot = new Map<number, number>() }: {
    readonly uncertainVolley?: boolean;
    readonly firstBlazeShot?: ReadonlyMap<number, number>;
  } = {},
) {
  const requiredTicks = remainingDrawTicks + SHIELD_READY_TICKS + HEAD_TURN_LEAD_TICKS + 2;
  const threats = [
    ...(defence?.projectiles.map(({ entity, impactInTicks }) => ({ id: entity.id,
      ticks: entity.name === "small_fireball" ? 0 : impactInTicks })) ?? []),
    ...(defence?.windupForecasts.map(({ entity, impactInTicks }) => ({ id: entity.id,
      ticks: entity.name === "blaze" ? firstBlazeShot.get(entity.id) ?? 0 : impactInTicks,
    })) ?? []),
  ].sort((a, b) => a.ticks - b.ticks);
  const earliest = threats[0];
  const held = (defence?.holdRemainingTicks ?? 0) > 0;
  return {
    safe: !uncertainVolley && !held && (!earliest || earliest.ticks > requiredTicks),
    requiredTicks,
    impactInTicks: earliest?.ticks ?? null,
    threatId: earliest?.id ?? defence?.heldProjectileId ?? null,
    reason: uncertainVolley ? "uncertain_volley" : held ? "held_impact" : earliest ? "predicted_impact" : "clear",
  };
}
