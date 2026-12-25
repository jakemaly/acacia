export const HOLD_GROUND_RANGE = 16;
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { observedEyeHeight } from "../../../world/block-visibility.js";
import type { CombatOutcome } from "../contract.js";
import { isHostile } from "../../perception/combat/threats.js";
import { isCreeper } from "../../perception/combat/creepers.js";
import { facing } from "../../weapons/aim.js";
import {
  canMeleeTarget,
  hasMeleeKnockbackRoom,
  hasSweepBystander,
  quarryDownAtLavaShore,
} from "../../weapons/melee.js";
import type { EndermanFight } from "./enderman.js";

import type { FightMovement } from "./movement.js";
import type { FightScene } from "./scene.js";
import type { FightWeapons } from "./weapons.js";
import { meleeDistance, waitingForDescendingCube, MELEE_RANGE } from "../../perception/combat/reach.js";
import { isRangedAttacker } from "../../perception/combat/observations.js";
import { type CombatLoadout } from "../../weapons/equipment.js";

const meleeThreatInReach = (scene: FightScene): boolean =>
  scene.perception.read().some((threat) => threat.meleeImminent);

const QUARRY_AT_LAVA_SHORE = "the quarry went down to a lava shore; a pursuit does not follow it off higher ground";
const HOVERING_FLIERS = new Set(["blaze", "ghast", "phantom"]);
const hoversAboveReach = (scene: FightScene): boolean =>
  scene.movement === "pursue" &&
  HOVERING_FLIERS.has(scene.target.name ?? "") &&
  scene.target.position.y - (scene.bot.entity.position.y + observedEyeHeight(scene.bot.entity)) > MELEE_RANGE;

const followsQuarryDownToLava = (scene: FightScene): boolean =>
  scene.movement === "pursue" &&
  quarryDownAtLavaShore(scene.navigation.world, scene.request.ground ?? scene.bot.entity.position, scene.target.position);

export async function runMeleeTurn(
  scene: FightScene,
  weapons: FightWeapons,
  locomotion: FightMovement,
  roof: EndermanFight,
  loadout: Extract<CombatLoadout, { kind: "melee" }>,
): Promise<CombatOutcome | null> {
  const distance = scene.target.position.distanceTo(scene.bot.entity.position);
  const guarded = loadout.shield !== null;

  if (meleeDistance(scene.bot, scene.target) > MELEE_RANGE && scene.holdsGround) {
    if (distance > HOLD_GROUND_RANGE) {
      return {
        ...scene.result("unreachable"),
        observation: `Target ${scene.targetId} left holding range without attacking.`,
      };
    }
    if (guarded) await weapons.raiseGuard();
    await scene.execution.run("hold", () => weapons.holdFacing(1));
    return null;
  }
  if (!canMeleeTarget(scene.bot, scene.target)) {
    if (scene.movement === "hold" || scene.position.plan || waitingForDescendingCube(scene.bot, scene.target)) {
      if (guarded) await weapons.raiseGuard();
      await scene.execution.run("hold", () => weapons.holdFacing(1));
      return null;
    }
    if (guarded && weapons.volleyActive() && !facing(scene.bot, scene.target)) {
      await weapons.raiseGuard();
      await weapons.faceGuard();
    }
    if (hoversAboveReach(scene)) {
      scene.hoverWaitStartedAt ??= scene.elapsedTicks;
      if (scene.elapsedTicks - scene.hoverWaitStartedAt < scene.policy.combat.protected_wait_ticks) {
        if (guarded) await weapons.raiseGuard();
        await scene.execution.run("hold", () => weapons.holdFacing(1));
        return null;
      }
    } else scene.hoverWaitStartedAt = null;
    if (followsQuarryDownToLava(scene))
      return { ...scene.result("unreachable"), observation: QUARRY_AT_LAVA_SHORE };
    const volley = guarded && isRangedAttacker(scene.target) ? locomotion.volleyStop : null;
    const stopped = await locomotion.approach(
      guarded && (weapons.projectileDefence() !== null || weapons.volleyActive() || weapons.projectileWithinStride() ||
        meleeThreatInReach(scene)),
      {
        get reason() { return volley?.when() ? volley.reason : QUARRY_AT_LAVA_SHORE; },
        when: () => (volley?.when() ?? false) || followsQuarryDownToLava(scene),
      },
    );
    if (stopped && !scene.settled()) {
      if (scene.settled()) return null;
      return { ...scene.result("unreachable"), observation: `Combat approach stopped: ${stopped}.` };
    }
    return null;
  }
  const immediateGuard =
    guarded &&
    (scene.perception.attackerIds.has(scene.target.id) ||
      meleeThreatInReach(scene) ||
      weapons.volleyActive() ||
      isRangedAttacker(scene.target) ||
      (scene.heightLimitedTarget && (scene.defendingAtStart || scene.roofTargetHostile())));
  const defendCurrentStance =
    !isHostile(scene.target) || scene.movement === "hold" || immediateGuard || roof.state.kind === "committed";
  if (
    !defendCurrentStance &&
    scene.bot.entity.onGround &&
    !hasMeleeKnockbackRoom(scene.navigation.world, scene.bot.entity.position, scene.target.position)
  ) {
    const stopped = await locomotion.approach(guarded, null);
    if (stopped && !scene.settled()) {
      return { ...scene.result("unreachable"), observation: `No supported melee stance: ${stopped}.` };
    }
    await waitForPhysicsTicks(scene.bot, 1, scene.signal);
    return null;
  }
  if (guarded) {
    await weapons.raiseGuard();
    if (scene.settled()) return null;
    if (weapons.volleyActive()) scene.projectileGuards++;
  }
  await weapons.readyWeapon();
  if (guarded) await weapons.faceGuard();
  else await weapons.face();
  if (scene.settled()) return null;
  if (!canMeleeTarget(scene.bot, scene.target)) return null;
  if (
    !defendCurrentStance &&
    scene.bot.entity.onGround &&
    !hasMeleeKnockbackRoom(scene.navigation.world, scene.bot.entity.position, scene.target.position)
  )
    return null;
  if (loadout.weapon?.name.endsWith("_sword") && hasSweepBystander(scene.bot, scene.target)) return null;
  if (!scene.policy.combat.melee)
    return {
      ...scene.result("capability_blocked"),
      reason: "policy",
      observation: "[COMBAT_CONSTRAINED] Melee is prohibited and no permitted shot is available.",
    };
  await scene.execution.run("swing", async () => {
    const knockback = isCreeper(scene.target);
    if (knockback) {
      weapons.itemUse.lowerShield();
      scene.bot.setControlState("sprint", true);
    }
    try { if (!weapons.strike(scene.target, loadout)) return; }
    finally { if (knockback) scene.bot.setControlState("sprint", false); }
    if (knockback) scene.perception.creeperClearance.require(
      scene.perception.creeperClearance.observe(scene.perception.tick, scene.perception.resolvedIds)
        .filter(threat => threat.id === scene.target.id),
    );
    await weapons.holdFacing(loadout.cooldownTicks);
  });
  return null;
}
