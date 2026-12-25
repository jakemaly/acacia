import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { dragonPhase, entityHealth, isDragonLanding, isDragonPerched } from "../../world/end-fight.js";
import { MAX_COLLECT_BLOCKS } from "../collect-block/contract.js";
import { carriedAutoEdibleFood, carriedDragonBeds, oneCycleBedMinimum } from "../dragon-loadout.js";
import { carriedCount } from "../../world/watchers/inventory-count.js";
import type { Facts } from "../../utils/facts.js";
import type { Position3 } from "../../utils/geometry.js";
import type { ActionResult } from "../action.js";
import { PORTAL_APPROACH_RANGE } from "../activate-portal/approach.js";
import { activatePortalResultSchema } from "../activate-portal/contract.js";
import { endCombatActionResultSchema } from "../end-combat-result.js";
import { exploreFrontierResultSchema, type FortressEvidence } from "../explore-frontier/contract.js";
import { locateStrongholdResultSchema } from "../locate-stronghold/contract.js";
import { isInLava, isInWater } from "../../survival/perception/body.js";
import { dropGround } from "../hunt-mob/target-selection.js";
import { pearlApproach } from "../hunt-endermen-under-umbrella/index.js";
import { isSafeScaffoldBlock, scaffoldBlockNames } from "../../navigation/mineflayer/movement-policy.js";
import { observedStandingCell } from "../navigate/navigate.js";
import type { Objective } from "./contract.js";
import { DRAGON_BED, dragonBedResultSchema } from "./dragon-bed.js";
import { planDragonBedStation, verifyDragonBedStation } from "./dragon-bed-station.js";
import { STRONGHOLD_STAIRS, strongholdStairOffset } from "./stronghold-stairs.js";
import { WAIT_FOR_FOUNTAIN } from "./wait-for-fountain.js";

export const childActions = ["navigate", "explore_frontier", "collect_block", "collect_mob_drop", "smelt_item", "craft_item", "equip",
  "build_structure", "activate_portal", "enter_nether_portal", "hunt_endermen_under_umbrella", "pick_up_items", "locate_stronghold",
  "enter_end_portal", "destroy_end_crystal", "prepare_dragon_perch", "attack_dragon_perch", "shoot_dragon", DRAGON_BED, STRONGHOLD_STAIRS,
  WAIT_FOR_FOUNTAIN] as const;
type ChildAction = typeof childActions[number];
export interface Step { action: ChildAction; label: string; args: unknown; maximumMs?: number; returnPortal?: Position3 }
interface Outcome { blocked: string | null; verified: Facts }
export type Route = Generator<Step, Outcome, ActionResult>;
const command = (action: ChildAction, label: string, args: unknown): Step => ({ action, label, args });
const done = (verified: Facts = null): Outcome => ({ blocked: null, verified });
const blocked = (reason: string, verified: Facts = null): Outcome => ({ blocked: reason, verified });
const dimension = (bot: Bot) => bot.game.dimension?.replace(/^minecraft:/, "");
const failure = (result: ActionResult) => result.status === "succeeded" ? null : result.error;

function* series(steps: readonly Step[]): Generator<Step, string | null, ActionResult> {
  for (const step of steps) {
    const result = yield step;
    if (result.status !== "succeeded") return `${step.label}: ${result.error}`;
  }
  return null;
}
const travel = (waypoints: readonly unknown[] = []) => waypoints.map((point, index) => command("navigate", `Reach waypoint ${index + 1}`, point));
const gather = (targets: readonly { block_name: string; count: number; item_name?: string }[] = []) => targets.map(target =>
  command("collect_block", target.item_name ? `Collect ${target.count} ${target.item_name} from ${target.block_name}`
    : `Collect ${target.count} from ${target.block_name}`, target));

function* prepare(objective: Extract<Objective, { kind: "prepare" }>): Route {
  const issue = yield* series([
    ...gather(objective.gather),
    ...(objective.hunt ? [command("collect_mob_drop", `Acquire ${objective.hunt.drop_name}`, objective.hunt)] : []),
    ...(objective.workstation ? [command("navigate", "Reach the workstation", objective.workstation)] : []),
    ...(objective.smelt ? [command("smelt_item", "Smelt the requested supplies", objective.smelt)] : []),
    ...(objective.craft ? [command("craft_item", "Craft the requested loadout", objective.craft)] : []),
    ...(objective.equip ? [command("equip", "Equip the requested loadout", objective.equip)] : []),
  ]);
  return issue ? blocked(issue) : done();
}

function* netherPortal(bot: Bot, objective: Extract<Objective, { kind: "nether_portal" }>): Route {
  const origin = dimension(bot);
  if (origin !== "overworld" && origin !== "the_nether")
    return blocked("Begin the portal objective in the Overworld or the Nether.");
  const destination = origin === "overworld" ? "the_nether" : "overworld";
  const { axis, ...interior } = objective.frame;
  const needed = Math.max(0, 10 - carriedCount(bot, "obsidian"));
  const existingPortal = bot.blockAt(new Vec3(interior.x, interior.y, interior.z))?.name === "nether_portal";
  if (!existingPortal) {
    const issue = yield* series([
      ...(objective.mine_obsidian && needed ? [command("collect_block", `Mine ${needed} missing obsidian`, { block_name: "obsidian", count: needed })] : []),
      command("build_structure", "Build the frame", { portal_frame: objective.frame }),
      command("activate_portal", "Light the frame", { ...interior, x: interior.x - (axis === "x" ? 1 : 0), z: interior.z - (axis === "z" ? 1 : 0) }),
    ]);
    if (issue) return blocked(issue);
  }
  if (!objective.enter) return done({ portal: interior, dimension: origin });
  const issue = failure(yield command("enter_nether_portal", destination === "the_nether" ? "Enter the Nether" : "Return to the Overworld", { ...interior, allow_low_supplies: objective.allow_low_supplies }));
  if (issue || dimension(bot) !== destination)
    return blocked(issue ?? `${destination === "the_nether" ? "Nether" : "Overworld"} arrival was not observed.`);
  const feet = bot.entity.position.floored();
  const returnCell = bot.blockAt(feet)?.name === "nether_portal" ? feet
    : bot.findBlocks({ matching: block => block.name === "nether_portal", maxDistance: 3, count: 1 })[0];
  const returnPortal = returnCell ? { x: returnCell.x, y: returnCell.y, z: returnCell.z } : null;
  return done({ portal: interior, from: origin, arrived: destination, returnPortal });
}

const loaded = (bot: Bot, name: string) => Object.values(bot.entities).filter(entity => entity?.isValid && entity.name === name && entity.position)
  .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));

function* fortress(bot: Bot, objective: Extract<Objective, { kind: "fortress_sortie" }>): Route {
  if (dimension(bot) !== "the_nether") return blocked("Begin a fortress sortie in the Nether with a verified return portal cell.");
  const { x, y, z } = objective.return_portal;
  const returnBlock = bot.blockAt(new Vec3(x, y, z));
  if (returnBlock && returnBlock.name !== "nether_portal")
    return blocked("The supplied return cell is loaded and has no active Nether portal. Confirm the return route before departing.");
  const targetRods = objective.rods ?? (bot.game.hardcore ? 8 : 15);
  const count = () => carriedCount(bot, "blaze_rod");
  let issue = count() < targetRods ? yield* series(travel(objective.approach)) : null;
  const hasBlaze = () => loaded(bot, "blaze").length > 0;
  let fortress: FortressEvidence | undefined;
  let hunted = false;
  if (!issue) {
    for (const approach of [null, ...objective.search]) {
      if (count() >= targetRods) break;
      if (approach) {
        const search = yield command("explore_frontier", "Search a different fortress approach",
          { ...approach, stop_at_fortress: fortress === undefined });
        if (search.status !== "succeeded" && !hasBlaze()) {
          issue = search.error;
          continue;
        }
        const observed = exploreFrontierResultSchema.safeParse(search);
        const sighting = observed.success ? observed.data.explored.fortress : undefined;
        fortress ??= sighting;
        if (!sighting && !hasBlaze()) {
          issue = "No fortress blocks or blazes observed on this search leg.";
          continue;
        }
        if (sighting && sighting.kind !== "blaze" && !hasBlaze()) {
          const at = sighting.position;
          const feet = observedFootingNear(bot, at, at.y + 1) ?? observedFootingNear(bot, at, at.y);
          if (!feet) {
            issue = "Observed fortress blocks without a standable approach nearby.";
            continue;
          }
          issue = failure(yield command("navigate", "Approach the observed fortress", { ...feet, range: 4, dig: false }));
          if (issue && !hasBlaze()) continue;
        }
      } else if (objective.search.length && !objective.approach?.length && !objective.camp_spawner && !hasBlaze()) {
        continue;
      }
      for (let round = 0; round < 3 && count() < targetRods; round++) {
        const before = count();
        hunted = true;
        if (objective.camp_spawner) {
          issue = failure(yield command("navigate", "Return near the named spawner", { ...objective.camp_spawner, range: 3, dig: false }));
          if (issue) break;
        }
        const hunt = yield {
          ...command("collect_mob_drop", `Collect ${targetRods - before} missing blaze rods`, {
            mob_name: "blaze", drop_name: "blaze_rod", count: targetRods - before, observe_for_ms: objective.observe_for_ms,
            ...(objective.camp_spawner && { camp_spawner: objective.camp_spawner }),
          }),
          maximumMs: objective.max_hunt_ms,
        };
        issue = failure(hunt);
        if (count() <= before || (issue && count() >= targetRods)) break;
      }
    }
  }
  const huntBlocker = issue;
  if (objective.search.length && !hunted && count() < targetRods && !hasBlaze() &&
      bot.health >= 16 && carriedAutoEdibleFood(bot) >= 8) {
    return blocked(`${huntBlocker ?? "No fortress found."} Still healthy in the Nether, so the sortie stayed here instead of returning. ` +
      (fortress ? "Travel to the observed fortress in short legs, then start a sortie there. "
        : "Continue from this position with a new sortie on another heading. ") + "Go back only for a concrete shortage.",
      { rods: count(), target: targetRods, returned: false, returnPortal: objective.return_portal, ...(fortress && { fortress }) });
  }
  issue = failure(yield {
    ...command("enter_nether_portal", "Return to the Overworld through the known portal", objective.return_portal),
    returnPortal: objective.return_portal,
  });
  const verified = { rods: count(), target: targetRods, returned: dimension(bot) === "overworld", returnPortal: objective.return_portal,
    ...(fortress && { fortress }) };
  if (issue || !verified.returned) return blocked(issue ?? "Overworld arrival was not observed.", verified);
  if (verified.rods < targetRods) return blocked(huntBlocker ?? "The bounded fortress search did not obtain the requested rods.", verified);
  return done(verified);
}

function* pearls(bot: Bot, objective: Extract<Objective, { kind: "pearls" }>): Route {
  const count = () => carriedCount(bot, "ender_pearl");
  if (count() >= objective.pearls) return done({ pearls: count(), target: objective.pearls });
  const approach = yield* series(travel(objective.approach));
  if (approach) return blocked(approach);
  let issue: string | null = null;
  for (let attempt = 0; attempt < objective.attempts && count() < objective.pearls; attempt++) {
    if (objective.search.length) {
      const search = objective.search[attempt];
      if (!search) break;
      const explored = yield command("explore_frontier", "Search for another sheltered Enderman encounter", search);
      if (explored.status !== "succeeded") {
        issue = explored.error;
        continue;
      }
    } else if (issue) break;
    const targets = loaded(bot, "enderman");
    if (!targets.length) { issue = "No loaded Endermen in this approach."; continue; }
    const nearest = targets[0]!;
    const rise = Math.abs(nearest.position.y - bot.entity.position.y);
    if (objective.terrain_aware && bot.health >= 16 && bot.entity.onGround && !isInWater(bot) && !isInLava(bot) &&
        rise >= 4 && rise <= 10 && nearest.position.distanceTo(bot.entity.position) <= 24 &&
        dropGround(bot, nearest).kind === "supported") {
      const start = count();
      const collected = yield { ...command("collect_mob_drop", "Collect one pearl across the slope", {
        mob_name: "enderman", drop_name: "ender_pearl", count: 1,
      }), maximumMs: 45_000 };
      if (collected.status !== "succeeded") return blocked(collected.error, { pearls: count(), target: objective.pearls });
      issue = count() > start ? null : "No pearl gain observed after the mobile hunt.";
      continue;
    }
    for (let leg = 0; ; leg++) {
      const site = pearlApproach(bot, objective.shelter_block);
      if (!site) break;
      if (leg === 2) return blocked("Endermen moved out of shelter range twice. Change search area.", { pearls: count(), target: objective.pearls });
      const move = yield { ...command("navigate", "Walk to a supported umbrella site", {
        x: site.x, y: site.y, z: site.z, range: 0, dig: false, scaffold: false, build: false,
      }), maximumMs: 15_000 };
      if (move.status !== "succeeded") return blocked(move.error, { pearls: count(), target: objective.pearls });
    }
    const before = count();
    const localIds = new Set(loaded(bot, "enderman").filter(e => e.position.distanceTo(bot.entity.position) <= 13).map(e => e.id));
    const fought = yield command("hunt_endermen_under_umbrella", "Build an umbrella and hunt under it", { block_name: objective.shelter_block, time_limit_ms: 75_000 });
    if (fought.status === "partial" || fought.status === "cancelled")
      return blocked(fought.error, { pearls: count(), target: objective.pearls });
    issue = failure(fought);
    if (fought.status === "succeeded" && count() < objective.pearls)
      yield { ...command("pick_up_items", "Collect pearls left by the sheltered hunt", { item: "ender_pearl", radius: 24 }), maximumMs: 15_000 };
    if (count() <= before && !issue) {
      const fresh = loaded(bot, "enderman").some(e => !localIds.has(e.id) && e.position.distanceTo(bot.entity.position) <= 24);
      if (!fresh || attempt + 1 === objective.attempts) issue = "The hunt did not yield an observed pearl.";
    }
  }
  const verified = { pearls: count(), target: objective.pearls };
  return count() >= objective.pearls ? done(verified) : blocked(issue ?? "No other loaded Endermen or observed search approach.", verified);
}

function observedFootingNear(bot: Bot, position: Position3, y: number): Position3 | null {
  const column = new Vec3(position.x, y, position.z);
  const offsets = [0, 1, -1, 2, -2];
  const foot = offsets.flatMap(x => offsets.map(z => column.offset(x, 0, z)))
    .sort((a, b) => a.distanceTo(column) - b.distanceTo(column))
    .find(point => observedStandingCell(bot, point));
  return foot ? { x: foot.x, y: foot.y, z: foot.z } : null;
}

function* stronghold(bot: Bot, objective: Extract<Objective, { kind: "stronghold" }>): Route {
  if (dimension(bot) !== "overworld") return blocked("Begin the Eye of Ender search in the Overworld.");
  const options = { search_id: objective.search_id, search_radius: objective.search_radius,
    continue_without_recommended_items: objective.continue_without_recommended_items };
  const issue = failure(yield command("locate_stronghold", "Estimate the stronghold from eyes", { ...options, phase: "estimate" }));
  if (issue) return blocked(issue);
  const located = yield command("locate_stronghold", "Refine the search and confirm the loaded portal frame", { ...options, phase: "locate" });
  const observation = locateStrongholdResultSchema.safeParse(located);
  if (located.status !== "succeeded" || !observation.success || !observation.data.confirmation)
    return blocked(failure(located) ?? "No End portal frame was confirmed.");
  const frame = observation.data.confirmation.position;
  for (const [index, point] of (objective.access ?? []).entries()) {
    if (!observedStandingCell(bot, new Vec3(point.x, point.y, point.z)))
      return blocked(`Stronghold access cell ${index + 1} has no observed dry, supported standing space.`, { frame, activated: false });
    const approach = yield command("navigate", `Reach confirmed stronghold access cell ${index + 1}`, { ...point, range: 0, dig: false, scaffold: false });
    if (approach.status !== "succeeded") return blocked(approach.error, { frame, activated: false });
  }
  if (!objective.activate) return done({ frame, activated: false });
  const feet = bot.entity.position.floored();
  if (objective.excavate_access && feet.y - frame.y > PORTAL_APPROACH_RANGE) {
    if (Math.max(Math.abs(feet.x - frame.x), Math.abs(feet.z - frame.z)) > strongholdStairOffset) {
      const surface = observedFootingNear(bot, frame, feet.y);
      if (!surface) return blocked("There is no loaded, dry access at the current level above the confirmed frame.", { frame, activated: false });
      const approach = yield command("navigate", "Reach the observed surface above the stronghold", { ...surface, range: 0, dig: false, scaffold: false });
      if (approach.status !== "succeeded") return blocked(approach.error, { frame, activated: false });
    }
    const stairs = yield command(STRONGHOLD_STAIRS, "Reach the confirmed frame depth by supported stairs", { frame });
    if (stairs.status !== "succeeded") return blocked(stairs.error, { frame, activated: false });
  }
  const activation = yield command("activate_portal", "Fill missing sockets and confirm the active portal", frame);
  const active = activatePortalResultSchema.safeParse(activation);
  if (activation.status !== "succeeded" || !active.success || active.data.portal.kind !== "end")
    return blocked(failure(activation) ?? "Active End portal contents were not confirmed.", { frame });
  const portal = active.data.portal.center;
  if (!objective.enter) return done({ frame, portal, activated: true });
  const entry = yield command("enter_end_portal", "Enter the confirmed End portal", { ...portal,
    allow_low_supplies: objective.allow_low_supplies, allow_distant_respawn: objective.allow_distant_respawn });
  return entry.status === "succeeded" && dimension(bot) === "the_end"
    ? done({ frame, portal, activated: true, arrived: "the_end" })
    : blocked(failure(entry) ?? "No End arrival was observed.", { frame, portal, activated: true });
}

type DragonObjective = Extract<Objective, { kind: "dragon_fight" }>;
const maximumStanceReturns = 40;

function* oneCycleDragonFight(bot: Bot, manualBed: DragonObjective["bed"]): Route {
  let bed = manualBed;
  if (!bed) {
    if (bot.version !== "1.21.4") return blocked("Automatic bed cycles need Minecraft Java 1.21.4.");
    const carriedBeds = carriedDragonBeds(bot);
    const observedDragon = loaded(bot, "ender_dragon")[0];
    const dragonHealth = (observedDragon && entityHealth(bot, observedDragon)) ?? 200;
    const bedMinimum = oneCycleBedMinimum(dragonHealth);
    if (carriedBeds < bedMinimum) return blocked(`Carry at least ${bedMinimum} beds for a dragon at ${Math.ceil(dragonHealth)} health. Twelve leaves a reserve against a full-health dragon.`,
      { bedsCarried: carriedBeds });
    if (bot.health < 16 || bot.food < 18) return blocked("Recover at least 16 health and 18 food before approaching the one-cycle station.");
    const fountain = yield command(WAIT_FOR_FOUNTAIN, "Observe the intact exit fountain before planning the bed station", {});
    if (fountain.status !== "succeeded") return blocked(fountain.error);
    const plan = planDragonBedStation(bot);
    if (plan.kind === "blocked") return blocked(plan.reason);
    const station = plan.station;
    const site = { head: { ...station.head }, foot: { ...station.foot }, stance: { ...station.stance } };
    yield command(WAIT_FOR_FOUNTAIN, "Wait for dragon breath to leave the bed station", { breath_clear_at: site.stance });
    const approach = yield command("navigate", "Reach the observed dry approach to the fountain station", {
      ...station.approach, range: 0, dig: true, scaffold: true,
    });
    if (approach.status !== "succeeded") return blocked(approach.error, { bedStation: site });
    const setup = station.build.blocks.length
      ? yield command("build_structure", "Build the protected bed station outside the exit portal", station.build) : null;
    const issue = verifyDragonBedStation(bot, station);
    if (issue) return blocked((setup && failure(setup)) ?? issue, { bedStation: site });
    bed = { ...site, one_cycle: true, wait_for_ticks: 7200, max_beds: Math.min(carriedBeds, 12) };
  }

  const site = { head: bed.head, foot: bed.foot, stance: bed.stance };
  const stationEvidence: Record<string, Facts> = !manualBed ? { bedStation: site } : {};
  const target = new Vec3(bed.stance.x, bed.stance.y, bed.stance.z);
  for (let attempt = 0; ; attempt++) {
    if (!manualBed) yield command(WAIT_FOR_FOUNTAIN, "Wait for dragon breath to leave the bed stance", { breath_clear_at: bed.stance });
    const stance = yield command("navigate", attempt
      ? "Return to the protected stance after the survival reflex" : "Reach the protected bed stance without modifying terrain", {
      ...bed.stance, range: 0, dig: false, scaffold: false,
    });
    if (stance.status !== "succeeded") {
      if (!manualBed && attempt < maximumStanceReturns) continue;
      return blocked(stance.error, stationEvidence);
    }
    const dragon = loaded(bot, "ender_dragon")[0];
    if (!dragon) return blocked("A loaded dragon is required for a bed one-cycle.", stationEvidence);
    const shot = yield command(DRAGON_BED, "Chain protected bed blasts during a single landing", {
      ...bed, entity_id: dragon.id, ...(!manualBed && { center_stance: true }),
    });
    const evidence = dragonBedResultSchema.safeParse(shot);
    const blast = evidence.success ? evidence.data.bed : undefined;
    const cycle = blast?.cycle;
    const verified = { crystalsDestroyed: 0, oneCycle: cycle?.complete ?? false, bedsUsed: cycle?.bedsUsed ?? 0,
      dragonHealthAtStart: cycle?.healthAtStart ?? null, bedDamage: cycle?.damage ?? 0, dragonDeathObserved: blast?.dragonDied ?? false,
      ...(cycle?.healingObserved ? { dragonHealingObserved: cycle.healingObserved } : {}),
      ...stationEvidence };
    if (blast?.dragonDied || (shot.status === "succeeded" && cycle?.complete)) return done(verified);
    if (!manualBed && cycle?.bedsUsed) return yield* oneCycleDragonFight(bot, undefined);
    const feet = bot.entity.position;
    const canReturn = !manualBed && attempt < maximumStanceReturns && shot.status === "failed" && blast?.released === false && cycle?.bedsUsed === 0 &&
      dimension(bot) === "the_end" && bot.health >= 16 && bot.food >= 18 && dragon.isValid &&
      !feet.floored().equals(target) && feet.distanceTo(target) <= 16;
    if (!canReturn) return blocked(failure(shot) ?? "The dragon death was not verified.", verified);
  }
}

function* dragonFight(bot: Bot, objective: DragonObjective): Route {
  if (dimension(bot) !== "the_end") return blocked("Enter the End before starting a dragon objective.");
  const issue = yield* series(travel(objective.approach));
  if (issue) return blocked(issue);
  const autoCycle = objective.strategy === "one_cycle" || (!objective.strategy && !objective.bed && bot.game.hardcore);
  if (autoCycle || objective.bed?.one_cycle) return yield* oneCycleDragonFight(bot, objective.bed);
  if (!loaded(bot, "ender_dragon").length && !loaded(bot, "end_crystal").length) yield command(WAIT_FOR_FOUNTAIN, "Observe the End fight before choosing a target", {});
  let crystalCount = 0;
  const skipped = new Map<number, string>();
  for (let cycles = 0; cycles < 12; cycles++) {
    const crystal = loaded(bot, "end_crystal").find(target => !skipped.has(target.id));
    if (!crystal) break;
    const request = {
      entity_id: crystal.id, weapon: objective.crystal_weapon, approach: objective.crystal_approach,
    };
    let result = yield command("destroy_end_crystal", "Destroy a loaded healing crystal and reach safe footing", request);
    let observation = endCombatActionResultSchema.safeParse(result);
    if (observation.success && observation.data.combat.outcome === "shot_missed" && bot.entities[crystal.id]?.isValid) {
      result = yield command("destroy_end_crystal", "Retry the loaded crystal after the observed miss", {
        ...request, weapon: objective.crystal_weapon === "auto" ? "melee" : objective.crystal_weapon,
      });
      observation = endCombatActionResultSchema.safeParse(result);
    }
    if (observation.success && observation.data.combat.outcome === "crystal_destroyed") ++crystalCount;
    else skipped.set(crystal.id, failure(result) ?? "Crystal removal was not confirmed.");
  }
  const remaining = loaded(bot, "end_crystal");
  if (remaining.length) return blocked(skipped.get(remaining[0]!.id) ?? "Loaded healing crystals remain after the bounded sequence.", {
    crystalsDestroyed: crystalCount, loadedCrystalsRemaining: remaining.length,
  });
  let blocker: string | null = null;
  let health: number | null = null;
  let bedDamage = 0;
  if (objective.bed) {
    const dragon = loaded(bot, "ender_dragon")[0];
    if (dragon) {
      const safeStance = yield command("navigate", "Reach the protected bed stance without modifying terrain", {
        ...objective.bed.stance, range: 0, dig: false, scaffold: false,
      });
      if (safeStance.status === "succeeded") {
        const shot = yield command(DRAGON_BED, "Place the bed and attempt one protected perch shot", { ...objective.bed, entity_id: dragon.id });
        const evidence = dragonBedResultSchema.safeParse(shot);
        if (evidence.success && evidence.data.status === "succeeded") {
          const { dragonDied, dragonHealthBefore, dragonHealthAfter } = evidence.data.bed;
          bedDamage = (dragonHealthBefore ?? 0) - (dragonHealthAfter ?? 0);
          if (dragonDied) return done({ crystalsDestroyed: crystalCount, bedDamage, dragonDeathObserved: true });
        }
      }
    }
  }
  let missedRangedWindows = 0;
  let preparedPerch = false;
  for (let round = 0; round < objective.rounds; round++) {
    const dragon = loaded(bot, "ender_dragon")[0];
    if (!dragon) return blocked("The dragon was not loaded. Its absence does not verify victory.", { crystalsDestroyed: crystalCount, bedDamage, dragonHealth: health });
    health = entityHealth(bot, dragon);
    const phase = dragonPhase(bot, dragon);
    const ranged = phase !== null && !isDragonLanding(phase) && !isDragonPerched(phase) &&
      carriedCount(bot, "bow") > 0 && carriedCount(bot, "arrow") > 0 && missedRangedWindows < 2;
    if (!ranged && !isDragonPerched(phase) && !preparedPerch) {
      preparedPerch = true;
      yield command("prepare_dragon_perch", "Prepare a reusable low perch approach", { entity_id: dragon.id });
    }
    const result = yield command(ranged ? "shoot_dragon" : "attack_dragon_perch", ranged ? "Attack the flying dragon by bow" : "Attack in the dragon's perch window", { entity_id: dragon.id });
    const evidence = endCombatActionResultSchema.safeParse(result);
    if (evidence.success && evidence.data.combat.outcome === "dragon_died")
      return done({ crystalsDestroyed: crystalCount, bedDamage, dragonDeathObserved: true });
    missedRangedWindows = ranged && (!evidence.success || evidence.data.combat.outcome !== "dragon_damaged") ? missedRangedWindows + 1 : 0;
    health = evidence.success ? evidence.data.combat.healthAfter ?? health : health;
    blocker = failure(result);
  }
  return blocked(blocker ?? "The bounded fight ended without an observed dragon death.", { crystalsDestroyed: crystalCount, bedDamage, dragonHealth: health });
}

const NETHER_TRAVEL: ReadonlySet<ChildAction> = new Set(["navigate", "explore_frontier", "hunt_endermen_under_umbrella"]);
export const NETHER_SCAFFOLD_FLOOR = 48;
export const NETHER_SCAFFOLD_STOCK = 128;
const RESTOCK_ATTEMPTS = 4;

export function isBroadGround(bot: Pick<Bot, "blockAt">, feet: Vec3): boolean {
  const solid = (x: number, y: number, z: number) => bot.blockAt(feet.offset(x, y, z))?.boundingBox === "block";
  return solid(0, -1, 0) && solid(0, -2, 0) && solid(0, -3, 0) &&
    solid(1, -1, 0) && solid(-1, -1, 0) && solid(0, -1, 1) && solid(0, -1, -1);
}

export function observeBroadGround(bot: Bot, lifetime: AbortSignal): () => Position3 | null {
  let last: { dimension: string | undefined; feet: Vec3 } | null = null;
  const observe = () => {
    if (!bot.entity?.onGround) return;
    const feet = bot.entity.position.floored();
    if (last?.feet.equals(feet) || !isBroadGround(bot, feet)) return;
    last = { dimension: dimension(bot), feet };
  };
  observe();
  bot.on("physicsTick", observe);
  lifetime.addEventListener("abort", () => bot.off("physicsTick", observe), { once: true });
  return () => last && last.dimension === dimension(bot) ? { x: last.feet.x, y: last.feet.y, z: last.feet.z } : null;
}

export function* stockedRoute(bot: Bot, route: Route, broadGround: () => Position3 | null = () => null): Route {
  let restocks = 0;
  const scaffolds = () => scaffoldBlockNames(bot).filter(name => isSafeScaffoldBlock(bot, name))
    .reduce((total, name) => total + carriedCount(bot, name), 0);
  function* restock(): Generator<Step, boolean, ActionResult> {
    if (dimension(bot) !== "the_nether" || scaffolds() >= NETHER_SCAFFOLD_FLOOR || restocks >= RESTOCK_ATTEMPTS) return false;
    restocks++;
    const before = scaffolds();
    const ground = broadGround();
    if (ground && !isBroadGround(bot, bot.entity.position.floored())) {
      const returned = yield command("navigate", "Return to solid ground for bridge blocks", { ...ground, range: 1 });
      if (returned.status !== "succeeded") return false;
    }
    while (scaffolds() < NETHER_SCAFFOLD_STOCK) {
      const count = Math.min(MAX_COLLECT_BLOCKS, NETHER_SCAFFOLD_STOCK - scaffolds());
      const mined = yield { ...command("collect_block", "Restock bridge blocks", { block_name: "netherrack", count }), maximumMs: 120_000 };
      if (mined.status !== "succeeded") break;
    }
    return scaffolds() > before;
  }
  let cursor = route.next();
  while (!cursor.done) {
    const step = cursor.value;
    if (NETHER_TRAVEL.has(step.action)) yield* restock();
    let result = yield step;
    while (step.action === "navigate" && result.status !== "succeeded" && (yield* restock())) result = yield step;
    cursor = route.next(result);
  }
  return cursor.value;
}

export function* objectiveRoute(bot: Bot, objective: Objective): Route {
  switch (objective.kind) {
    case "prepare": return yield* prepare(objective);
    case "nether_portal": return yield* netherPortal(bot, objective);
    case "fortress_sortie": return yield* fortress(bot, objective);
    case "pearls": return yield* pearls(bot, objective);
    case "stronghold": return yield* stronghold(bot, objective);
    case "dragon_fight": return yield* dragonFight(bot, objective);
    case "journey": {
      const issue = yield* series(travel(objective.waypoints));
      return issue ? blocked(issue) : done();
    }
    case "mine": {
      const approach = yield* series(travel(objective.approach));
      if (approach) return blocked(approach);
      const collection = yield* series(gather(objective.targets));
      const destination = objective.return_to;
      const returnIssue = destination && (yield* series([command("navigate", "Return to the requested position", destination)]));
      return returnIssue || collection ? blocked([collection, returnIssue].filter(Boolean).join("; ")) : done();
    }
    case "build": {
      const issue = failure(yield command("build_structure", "Build and audit the requested cells", objective.structure));
      return issue ? blocked(issue) : done();
    }
  }
}
