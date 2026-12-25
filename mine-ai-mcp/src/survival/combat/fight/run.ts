import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { ProtectedAttackProgress } from "../attack-progress.js";
import type { FightOutcome } from "../engagement.js";
import { type CombatExecutionSnapshot } from "../execution.js";
import { incomingShieldProjectiles } from "../../perception/combat/shield-projectiles.js";
import { isHostile } from "../../perception/combat/threats.js";
import { CombatPosition } from "../../positioning/combat/position.js";

import { CoverFight } from "./cover.js";
import { EndermanFight } from "./enderman.js";
import { FightMovement } from "./movement.js";
import { observeFight } from "./observe.js";
import { FightScene, type FightEnvironment, type FightRequest } from "./scene.js";
import { runFightTurn } from "./turn.js";
import { FightWeapons } from "./weapons.js";
import { BlastDefence } from "./blast.js";
import { isWindingUpAtBot, meleeImminent } from "../../perception/combat/observations.js";
function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
export async function runMobFight(
  environment: FightEnvironment,
  request: FightRequest,
  protectedProgress: ProtectedAttackProgress,
  observe: { position(value: CombatPosition): void; execution(read: () => CombatExecutionSnapshot): void },
): Promise<FightOutcome> {
  using scene = new FightScene(environment, request, protectedProgress);
  scene.reportProgress("started");
  if (!scene.requestedTarget.isValid) {
    scene.reportProgress("ended", "target_lost");
    return scene.result("target_lost");
  }
  const weapons = new FightWeapons(scene, {
    recoverFooting: () => locomotion.recoverFooting(),
    returnToCover: () => cover.returnToCover(),
  });
  const blast = new BlastDefence(scene, weapons);
  const locomotion = new FightMovement(scene, weapons, blast.protect);
  const cover = new CoverFight(scene, weapons, locomotion);
  using roof = new EndermanFight(scene, weapons, locomotion);
  observe.position(scene.position);
  observe.execution(() => scene.execution.snapshot(scene.attacks));
  const observation = observeFight(scene, weapons, locomotion, cover, roof);
  let outcome: FightOutcome;
  try {
    while (true) {
      await scene.responsiveness.checkpoint(scene.signal);
      if (scene.bot.health <= 0) { outcome = scene.result("bot_died"); break; }
      const tickBefore = scene.elapsedTicks;
      scene.observeBoundary();
      const tactic = scene.tactics.observe(scene, weapons);
      const effect = await scene.tactics.run(tactic, async () => {
        if (tactic.kind === "recover_footing") { await locomotion.recoverFooting(); return null; }
        if (tactic.kind === "counter_blast") return blast.counter(tactic.targetId);
        if (tactic.kind === "blast_barrier") return blast.barrier(tactic.cell);
        if (tactic.kind === "brace_blast") return blast.brace();
        if (tactic.kind === "constrained") return { ...scene.result("capability_blocked"), reason: "policy" as const,
          observation: "[COMBAT_CONSTRAINED] Blast danger requires withdrawal, but combat retreat is prohibited." };
        if (tactic.kind === "escape") {
          const threats = tactic.threatIds.map(id => scene.bot.entities[id])
            .filter(entity => entity?.isValid && !scene.perception.resolvedIds.has(entity.id))
            .sort((a, b) => a.position.distanceTo(scene.bot.entity.position) - b.position.distanceTo(scene.bot.entity.position));
          const threat = threats.find(entity => entity === scene.target) ?? threats[0];
          if (threat && scene.target !== threat) {
            scene.focus(threat);
            return null;
          }
          return locomotion.retreat();
        }
        return runFightTurn(scene, weapons, locomotion, cover, roof, tactic);
      });
      if (effect.kind === "interrupted") continue;
      const next = effect.value;
      if (next) {
        if (scene.observed === "died" || scene.observed === "target_lost") {
          const volley = await scene.tactics.run({ kind: "guard" }, () => weapons.guardFinalVolley());
          if (volley.kind === "interrupted") continue;
        }
        outcome = next;
        break;
      }
      if (scene.elapsedTicks === tickBefore) await waitForPhysicsTicks(scene.bot, 1, scene.signal);
    }
  } catch (cause) {
    outcome =
      scene.dragonDefense.signal.aborted && !scene.parentSignal.aborted
        ? { ...scene.result("defence_required"), observation: String(scene.dragonDefense.signal.reason) }
        : scene.responseRequired.signal.aborted && !scene.parentSignal.aborted
          ? { ...scene.result("response_required"), observation: String(scene.responseRequired.signal.reason),
              response: scene.boundaryDecision?.kind === "respond" ? scene.boundaryDecision.response : null }
          : scene.signal.aborted
            ? scene.result("cancelled")
            : scene.failure(message(cause));
  } finally {
    observation.stopEffects();
  }
  const keepGuard =
    !scene.ownerSignal.aborted &&
    (Object.values(scene.bot.entities).some(
      (entity) => entity.isValid && entity !== scene.target && !scene.dead.has(entity.id) &&
        (meleeImminent(scene.bot, entity) || (isHostile(entity) && isWindingUpAtBot(scene.bot, entity))),
    ) || incomingShieldProjectiles(scene.bot).length > 0);
  try {
    await scene.execution.run("release", () =>
      weapons.itemUse.neutralise(async () => {
        if (scene.footingRecovery.needed && !scene.signal.aborted) await locomotion.recoverFooting();
        if (scene.ownerSignal.aborted) locomotion.footing.release();
        else await locomotion.footing.stop(scene.ownerSignal);
      }, scene.ownerSignal, keepGuard),
    );
    scene.reportProgress("ended", outcome.kind, "observation" in outcome ? outcome.observation : null);
    return outcome;
  } catch (cause) {
    const primary = outcome.kind === "failed" ? `${outcome.observation}; ` : "";
    scene.reportProgress("ended", "cleanup_failed");
    return scene.failure(`${primary}Combat cleanup failed: ${message(cause)}`);
  } finally {
    observation.close();
  }
}
