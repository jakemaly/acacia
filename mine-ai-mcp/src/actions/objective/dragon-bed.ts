import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { z } from "zod";
import { centerOnCell, steeringPortFor } from "../../navigation/index.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { endermanGazeRisk } from "../../survival/perception/combat/gaze.js";
import { fullProtectionBlock } from "../../survival/positioning/combat/build-protection.js";
import { asVec3 } from "../../utils/geometry.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { isAir } from "../../world/block-classification.js";
import { dragonExposure, incomingDragonFireballs, perchedDragonContact, protectDragonBedStance } from "../../world/dragon-hazards.js";
import { dragonPhase, dragonTakeoffPhase, entityHealth, isDragonLanding, isDragonPerched, perchedDragonHeadPosition, trackDragonBedHead } from "../../world/end-fight.js";
import { USE_RAY_REACH } from "../../world/liquid.js";
import { placeBlock } from "../../world/procedures/placement.js";
import { setSneaking } from "../../world/procedures/sneak.js";
import { carriedCount } from "../../world/watchers/inventory-count.js";
import { actionResultSchema, defineAction } from "../action.js";
import { isBedBlock } from "../sleep/bed-placement.js";
import { dragonBedShape } from "./contract.js";
import { bedAim, blastResistant, protectedBedBlast, rayCell } from "./dragon-bed-geometry.js";

export { protectedBedBlast } from "./dragon-bed-geometry.js";

export const DRAGON_BED = "dragon_bed";
const requestSchema = z.strictObject({ ...dragonBedShape, entity_id: z.number().int().positive(),
  center_stance: z.boolean().default(false) });
const evidenceSchema = z.strictObject({ state: z.enum(["preparing", "perch_window", "observe_explosion"]),
  released: z.boolean(), explosionObserved: z.boolean(), bedGone: z.boolean(), dragonDied: z.boolean(),
  dragonHealthBefore: z.number().nullable(), dragonHealthAfter: z.number().nullable(), minimumPlayerHealth: z.number(),
  cycle: z.strictObject({
    complete: z.boolean(), bedsUsed: z.number().int(), healthAtStart: z.number().nullable(), damage: z.number(),
    healingObserved: z.number().nonnegative().default(0),
    shots: z.array(z.strictObject({ before: z.number(), after: z.number(), phase: z.number(), tick: z.number().int() })),
    closestHeadDistance: z.number().nullable(), lastPhase: z.number().nullable(),
  }).optional() });
export const dragonBedResultSchema = actionResultSchema({ bed: evidenceSchema });
type BedEvidence = z.output<typeof evidenceSchema>;
type BedRequest = z.output<typeof requestSchema>;
type Block = NonNullable<ReturnType<Bot["blockAt"]>>;

const UP = new Vec3(0, 1, 0);
const clickFaces = [new Vec3(0, -1, 0), UP, new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
const facings = ["north", "east", "south", "west"];
const minimumHealth = 16;
const observationTicks = 18;
const airborneSettlementTicks = 100;
const fullDragonHealth = 200;
const damageCooldownTicks = 11;
const dyingPhase = 9;
const landingBedRadius = 5.3;
const repeatBedRadius = 4.3;
const lostBedLimit = 2;

function reachableBedClick(bot: Bot, eye: Vec3, block: Block, allowFace: boolean): { face?: Vec3; cursor?: Vec3 } | null {
  const center = block.position.offset(0.5, 0.5, 0.5);
  const delta = center.minus(eye);
  if (!allowFace) return delta.norm() <= 4 && rayCell(bot.world, eye, delta, delta.norm() + 0.1)?.equals(block.position) ? {} : null;
  const aim = bedAim(bot.world, eye, block.position, observeMineflayerBlock(block).collisionShapes);
  const ray = aim && bot.world.raycast(eye, aim.minus(eye).normalize(), USE_RAY_REACH);
  const normal = ray && clickFaces[ray.face];
  return ray && normal ? { face: normal, cursor: ray.intersect.minus(block.position) } : null;
}

function correctBed(block: Block | null, part: "head" | "foot", facing: string): block is Block {
  if (!block || !isBedBlock(block.name)) return false;
  const state = block.getProperties();
  return state.part === part && state.facing === facing;
}

function stanceBlocker(bot: Bot, stance: Vec3, blast?: Vec3): string | null {
  const feet = bot.entity.position;
  if (!feet.floored().equals(stance) || !bot.entity.onGround ||
      Reflect.get(bot.entity, "isInWater") === true || Reflect.get(bot.entity, "isInLava") === true)
    return "Stand in the requested supported bed stance.";
  for (const x of [-0.32, 0.32]) for (const z of [-0.32, 0.32]) {
    if (!blastResistant(bot.blockAt(feet.offset(x, -1, z)))) return "The whole stance needs obsidian or bedrock footing that survives the blast.";
  }
  if (bot.health < minimumHealth || dragonExposure(bot, feet) > 0 || incomingDragonFireballs(bot).length || perchedDragonContact(bot, feet))
    return "Health or dragon hazards make the bed stance unsafe.";
  return !blast || protectedBedBlast(bot, feet, blast) ? null : "Obsidian or bedrock does not cover the standing body from the bed head.";
}

export function createDragonBedSkill(bot: Bot) {
  return defineAction({
    name: DRAGON_BED,
    description: "Detonate one protected bed or chain verified bed blasts through one dragon landing and departure.",
    execution: { kind: "resumable_task" },
    inputSchema: requestSchema,
    resultSchema: dragonBedResultSchema,
    parse: input => requestSchema.parse(input),
    formatResult: result => result.status,
    begin: (request: BedRequest, lifetime, observe) => {
      const head = asVec3(request.head), foot = asVec3(request.foot), stance = asVec3(request.stance);
      const blast = head.offset(0.5, 0.5, 0.5);
      const direction = head.minus(foot);
      const facing = facings[direction.x === 1 ? 1 : direction.x === -1 ? 3 : direction.z === 1 ? 2 : 0]!;
      const dragon = bot.entities[request.entity_id];
      const tracking = request.one_cycle && dragon && trackDragonBedHead(bot, dragon);
      let tick = 0;
      if (request.one_cycle && bot.version === "1.21.4" && bot.game.dimension === "the_end" &&
          dragon?.name === "ender_dragon" && direction.y === 0 && Math.abs(direction.x) + Math.abs(direction.z) === 1) {
        protectDragonBedStance(bot, { dragon, verified: () => stanceBlocker(bot, stance, blast) === null,
          head: () => tick >= 10 && tracking ? tracking.position() : null }, lifetime);
      }
      let state: BedEvidence["state"] = "preparing";
      let released = false, exploded = false, bedGone = false, died = false;
      let shotTick = 0, shotPhase = 0, phase: number | null = null;
      let healthAtShot: number | null = null, healthAfter: number | null = null;
      let minimumPlayerHealth = bot.health;
      let bedsUsed = 0, damage = 0, healingObserved = 0, closestHeadDistance: number | null = null;
      let lostBeds = 0;
      let complete = false, tookOff = false, departed = false, airborneDeath = false, settled = false;
      const shots: NonNullable<BedEvidence["cycle"]>["shots"] = [];
      const loaded = () => bot.game.dimension === "the_end" && dragon?.isValid && bot.entities[request.entity_id] === dragon;
      const inWindow = () => isDragonPerched(phase) || (request.one_cycle &&
        (isDragonLanding(phase) || (bedsUsed > 0 && phase === dragonTakeoffPhase)));
      const available = (block: Block | null) => isAir(block) || (request.one_cycle && block?.name === "fire");
      const readBed = () => {
        const headBlock = bot.blockAt(head), footBlock = bot.blockAt(foot);
        const pair = correctBed(headBlock, "head", facing) && correctBed(footBlock, "foot", facing) &&
          headBlock.name === footBlock.name ? { head: headBlock, foot: footBlock } : null;
        return { headBlock, footBlock, pair };
      };
      const damaged = () => died || (healthAtShot !== null && healthAfter !== null && healthAfter < healthAtShot);
      const capture = () => {
        minimumPlayerHealth = Math.min(minimumPlayerHealth, bot.health);
        if (loaded() && dragon) {
          phase = dragonPhase(bot, dragon);
          if (released && !settled && !died) {
            healthAfter = entityHealth(bot, dragon) ?? healthAfter;
            died ||= healthAfter === 0;
            airborneDeath ||= request.one_cycle && phase === dyingPhase && healthAfter === 1;
          }
          if (request.one_cycle && bedsUsed > 0 && !died && !(released && phase === dyingPhase)) {
            if (phase === dragonTakeoffPhase) tookOff = true;
            else if (phase !== null && (tookOff || (!isDragonLanding(phase) && !isDragonPerched(phase)))) departed = true;
          }
        }
        if (released && bot.game.dimension === "the_end") {
          const first = bot.blockAt(head), second = bot.blockAt(foot);
          bedGone ||= Boolean(first && second && !isBedBlock(first.name) && !isBedBlock(second.name));
          const limit = airborneDeath ? airborneSettlementTicks : observationTicks;
          settled ||= tick - shotTick <= limit && exploded && bedGone && damaged() &&
            bot.health > 0 && bot.entity.onGround && (!airborneDeath || died);
        }
      };
      const deathObserved = (entity: Bot["entity"]) => {
        if (released && !settled && entity === dragon && bot.game.dimension === "the_end") { died = true; healthAfter = 0; }
      };
      const blastObserved = (packet: { x: number; y: number; z: number }) => {
        if (released && bot.game.dimension === "the_end" && blast.distanceTo(new Vec3(packet.x, packet.y, packet.z)) < 0.1) exploded = true;
      };
      const tickObserved = () => { ++tick; capture(); };
      const dragonUpdated = (entity: Bot["entity"]) => { if (entity === dragon) capture(); };
      bot.on("physicsTick", tickObserved);
      bot.on("entityUpdate", dragonUpdated);
      bot.on("entityDead", deathObserved);
      bot._client.on("explosion", blastObserved);
      lifetime.addEventListener("abort", () => {
        if (tracking) tracking.dispose();
        bot.off("physicsTick", tickObserved);
        bot.off("entityUpdate", dragonUpdated);
        bot.off("entityDead", deathObserved);
        bot._client.off("explosion", blastObserved);
      }, { once: true });
      const evidence = (): BedEvidence => ({ state, released, explosionObserved: exploded, bedGone, dragonDied: died,
        dragonHealthBefore: healthAtShot, dragonHealthAfter: healthAfter, minimumPlayerHealth,
        ...(request.one_cycle ? { cycle: { complete, bedsUsed, damage, healingObserved, healthAtStart: shots[0]?.before ?? healthAtShot,
          shots: [...shots], closestHeadDistance, lastPhase: phase } } : {}) });
      const fail = (error: string) => ({ status: bedsUsed > 0 ? "partial" as const : "failed" as const, error, bed: evidence() });
      observe(() => ({ baseline: { targetId: request.entity_id, ...request.head }, checkpoint: evidence(),
        completion: { kind: "event", observed: request.one_cycle ? complete : exploded && bedGone && damaged(),
          owes: request.one_cycle ? "Observe a full-health bed kill in the same dragon landing." : "Observe the targeted bed blast and damage to the same dragon." } }));

      async function observeBlast(signal: AbortSignal) {
        for (;;) {
          signal.throwIfAborted();
          capture();
          if (settled) return { status: "succeeded" as const, bed: evidence() };
          if (tick - shotTick >= (airborneDeath ? airborneSettlementTicks : observationTicks)) break;
          await waitForPhysicsTicks(bot, 1, signal);
        }
        return fail(exploded && bedGone && damaged()
          ? "The blast damaged the dragon, but a living and grounded player or the ensuing dragon death was not confirmed."
          : "The bed click was sent but the blast and dragon damage were not both confirmed.");
      }

      async function prepareBed(signal: AbortSignal, recovering = false) {
        for (;;) {
          const { headBlock, footBlock, pair } = readBed();
          if (pair) return null;
          const item = bot.inventory.items().find(stack => isBedBlock(stack.name));
          const support = bot.blockAt(foot.minus(UP));
          if (!item || !available(headBlock) || !available(footBlock) ||
              !support || !fullProtectionBlock(support) || !fullProtectionBlock(bot.blockAt(head.minus(UP))))
            return "The oriented bed is absent and the exact supported footprint cannot be prepared.";
          const place = (fastOrientation: boolean) => placeBlock(bot, { item, support, face: UP, lookDirection: direction,
            fastOrientation, expectedCells: [head, foot], matches: block => isBedBlock(block.name), signal });
          const reload = request.one_cycle && (bedsUsed > 0 || recovering || lostBeds > 0);
          const before = request.one_cycle ? carriedCount(bot, item.name) : 0;
          capture();
          const initialPhase = phase;
          const confirmedEmptyPlacement = (result: Awaited<ReturnType<typeof place>>) =>
            result.kind === "failed" &&
            result.error === `Server processed placement, but block at ${foot} is still ${footBlock?.name}`;
          const canRearm = () => {
            capture();
            signal.throwIfAborted();
            return loaded() && !released && !departed && phase === initialPhase && inWindow() &&
              fullProtectionBlock(bot.blockAt(foot.minus(UP))) && fullProtectionBlock(bot.blockAt(head.minus(UP))) &&
              stanceBlocker(bot, stance, blast) === null;
          };
          let placement = await place(reload);
          if (reload && confirmedEmptyPlacement(placement)) {
            if (carriedCount(bot, item.name) === before && canRearm() &&
                bot.blockAt(foot)?.name === footBlock?.name && bot.blockAt(head)?.name === headBlock?.name) {
              placement = await place(false);
            }
          }
          const armed = readBed();
          if (placement.kind === "placed" && armed.pair) return null;
          if (request.one_cycle && lostBeds < lostBedLimit &&
              (placement.kind === "placed" || confirmedEmptyPlacement(placement)) &&
              carriedCount(bot, item.name) === before - 1 && available(armed.footBlock) && available(armed.headBlock) &&
              canRearm()) {
            ++lostBeds;
            continue;
          }
          if (placement.kind === "failed") return placement.error;
          return "The server did not confirm both halves of the oriented bed after placement.";
        }
      }

      async function fireWhenReady(signal: AbortSignal) {
        state = "perch_window";
        let halfMissingAt: number | null = null;
        let aimObstructed = false;
        while (tick < request.wait_for_ticks) {
          signal.throwIfAborted();
          capture();
          if (!loaded() || !dragon) return "The targeted dragon is no longer loaded.";
          if (departed) return "The dragon left the original landing window before a full-health bed kill.";
          const readyHealth = entityHealth(bot, dragon);
          if (request.one_cycle && readyHealth !== null) {
            if (bedsUsed === 0 && readyHealth !== fullDragonHealth) return "A bed one-cycle needs a dragon with 200 HP.";
            if (readyHealth < (shots.at(-1)?.after ?? fullDragonHealth))
              return "The dragon lost health outside a verified bed blast.";
          }
          const window = inWindow();
          const { headBlock, footBlock, pair } = readBed();
          if (request.one_cycle && window && !pair) {
            const reason = stanceBlocker(bot, stance, blast);
            if (reason) return reason;
            if (available(headBlock) && available(footBlock) && lostBeds < lostBedLimit) {
              ++lostBeds;
              state = "preparing";
              const replacement = await prepareBed(signal, true);
              if (replacement) return replacement;
              state = "perch_window";
              halfMissingAt = null;
              continue;
            }
            halfMissingAt ??= tick;
            const changing = (correctBed(headBlock, "head", facing) && available(footBlock)) ||
              (correctBed(footBlock, "foot", facing) && available(headBlock));
            if (!changing || tick - halfMissingAt > 1)
              return `The intended bed disappeared or changed (foot ${footBlock?.name ?? "unloaded"}, head ${headBlock?.name ?? "unloaded"}).`;
            await waitForPhysicsTicks(bot, 1, signal);
            continue;
          }
          halfMissingAt = null;
          const target = request.one_cycle ? tracking && tracking.position() : perchedDragonHeadPosition(bot, dragon)?.offset(0, 0.5, 0);
          const distance = target ? target.distanceTo(blast) : null;
          if (window && distance !== null) closestHeadDistance = Math.min(closestHeadDistance ?? distance, distance);
          const radius = request.one_cycle ? (isDragonLanding(phase) ? landingBedRadius : repeatBedRadius) : 1.75;
          if (window && distance !== null && distance < radius &&
              (bedsUsed === 0 || tick - shotTick >= damageCooldownTicks)) {
            const body = bot.entity.position;
            const eye = body.offset(0, observedEyeHeight(bot.entity), 0);
            const reason = stanceBlocker(bot, stance, blast);
            if (reason) return reason;
            if (!pair) return "The intended oriented bed disappeared or changed.";
            if (readyHealth === null || readyHealth <= 0) return "Live dragon health could not be confirmed before the bed click.";
            const footClick = reachableBedClick(bot, eye, pair.foot, request.one_cycle);
            const clicked = footClick ? pair.foot : pair.head;
            const click = footClick ?? (request.one_cycle ? reachableBedClick(bot, eye, pair.head, true) : null);
            if (!click && !request.one_cycle) return "The bed foot is out of clear reach from the protected stance.";
            if (!click) {
              aimObstructed = true;
              await waitForPhysicsTicks(bot, 1, signal);
              continue;
            }
            const aim = clicked.position.offset(0.5, 0.5, 0.5), delta = aim.minus(eye);
            if (endermanGazeRisk(bot, body, Math.atan2(-delta.x, -delta.z), Math.atan2(delta.y, Math.hypot(delta.x, delta.z))))
              return "A nearby Enderman made the bed aim unsafe.";
            await bot.lookAt(aim, true);
            signal.throwIfAborted();
            capture();
            if (request.one_cycle) {
              if (departed || !inWindow() || !loaded()) return "The dragon left the bed window while the click was being prepared.";
              if (readyHealth !== entityHealth(bot, dragon)) continue;
            }
            const readyBed = readBed().pair;
            if (!readyBed || readyBed.foot.name !== pair.foot.name) continue;
            setSneaking(bot, false);
            signal.throwIfAborted();
            healthAtShot = healthAfter = readyHealth;
            shotTick = tick;
            shotPhase = phase ?? 0;
            state = "observe_explosion";
            released = true;
            ++bedsUsed;
            await bot.activateBlock(clicked, click.face, click.cursor);
            return null;
          }
          const reason = stanceBlocker(bot, stance);
          if (reason) return reason;
          await waitForPhysicsTicks(bot, 1, signal);
        }
        return aimObstructed ? "No safe, reachable bed face became visible during the verified shot window."
          : "No dragon head entered the verified bed window before the wait expired.";
      }

      return async ({ signal = lifetime }) => {
        if (bot.version !== "1.21.4" || bot.game.dimension !== "the_end" || dragon?.name !== "ender_dragon")
          return fail("Bed shots need a loaded dragon in the 1.21.4 End.");
        if (direction.y !== 0 || Math.abs(direction.x) + Math.abs(direction.z) !== 1)
          return fail("The requested bed halves must share an edge on the same level.");
        for (;;) {
          if (!released) {
            if (departed) return fail("The dragon left the original landing window before a full-health bed kill.");
            const feet = bot.entity.position;
            if (request.center_stance && Math.hypot(feet.x - stance.x - 0.5, feet.z - stance.z - 0.5) > 0.17) {
              const reason = stanceBlocker(bot, stance);
              if (reason) return fail(reason);
              if (!await centerOnCell(steeringPortFor(bot), stance, signal))
                return fail("Could not settle at the centre of the protected bed stance.");
            }
            const issue = stanceBlocker(bot, stance, blast) ?? await prepareBed(signal) ?? await fireWhenReady(signal);
            if (issue) return fail(issue);
          }
          const result = await observeBlast(signal);
          if (!request.one_cycle || result.status !== "succeeded" || healthAtShot === null || healthAfter === null) return result;
          healingObserved += healthAtShot - (shots.at(-1)?.after ?? fullDragonHealth);
          shots.push({ before: healthAtShot, after: healthAfter, phase: shotPhase, tick: shotTick });
          damage += healthAtShot - healthAfter;
          if (died) {
            complete = !departed && shots[0]?.before === fullDragonHealth && damage === fullDragonHealth + healingObserved;
            return complete ? { status: "succeeded" as const, bed: evidence() } : fail("The death did not verify a full-health kill in one landing.");
          }
          if (bedsUsed >= request.max_beds) return fail("The bed limit was reached without an observed dragon death.");
          if (departed) return fail("The dragon left the original landing window before a full-health bed kill.");
          released = exploded = bedGone = airborneDeath = settled = false;
          healthAtShot = healthAfter = null;
          state = "preparing";
        }
      };
    },
  });
}
