import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { centerOnCell, steeringPortFor } from "../../navigation/index.js";
import { dryGroundedDigTime, selectHarvestTool } from "../../navigation/mineflayer/movement-policy.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import { cellIntersectsBody } from "../../utils/geometry.js";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { findPlacementSupport, type WorldBlock } from "../../world/index.js";
import type { ResponseContext } from "../perception/combat/context.js";
import { recoveryAvailable } from "../perception/combat/recovery.js";
import { isThreat } from "../perception/combat/threats.js";
import { permitsHide, permittedCombatItems } from "../policy/combat/permissions.js";
import { buildProtection, fullProtectionBlock } from "../positioning/combat/build-protection.js";
import { countCapBlocks } from "../positioning/combat/hide-blocks.js";
import { PROTECTION_SIDES, protectionShell } from "../positioning/combat/planner.js";
import { CombatItemUse } from "../weapons/item-use.js";
import { canMeleeTarget, combatItemsForTarget, hasSweepBystander } from "../weapons/melee.js";
import { shieldFacing } from "../weapons/shield-facing.js";
import { SHIELD_READY_TICKS } from "../perception/combat/observations.js";
import { recoverUnderCover, type CoveredRecovery } from "./recover.js";
import { ensureOffHandShield, equipCombatLoadout, holdsShield, selectMeleeLoadout } from "../weapons/equipment.js";

function shelterFeet(bot: Bot): Vec3 {
  const cell = navigationFeet(bot.entity.position, bot.entity.onGround);
  return new Vec3(cell.x, cell.y, cell.z);
}

function footprintCells(bot: Bot): Vec3[] {
  const { position } = bot.entity;
  const feet = shelterFeet(bot);
  const cells: Vec3[] = [];
  for (let x = Math.floor(position.x - 0.3); x < position.x + 0.3; x++)
    for (let z = Math.floor(position.z - 0.3); z < position.z + 0.3; z++) cells.push(new Vec3(x, feet.y, z));
  const away = (cell: Vec3) => Math.hypot(cell.x + 0.5 - position.x, cell.z + 0.5 - position.z);
  return cells.sort((a, b) => away(a) - away(b));
}

type Entity = Parameters<Bot["attack"]>[0];

export const HIDE_DEPTH = 3;
export const WALL_IN_BLOCKS = 10;
const SIDES = PROTECTION_SIDES;
const DESCENT_TICKS = 20;
const SHAFT_REACH = 2;
const PARTIAL_SHELL_RETRIES = 60;

interface HideEvidence {
  readonly recovery: CoveredRecovery | null;

  readonly dug: number;
  readonly walled: number;
  readonly capped: boolean;
  readonly enclosed: boolean;
  readonly ate: string | null;
  readonly swings: number;
  readonly healthAfter: number;
  readonly hungerAfter: number;
}

type HideConclusion =
  | {
      readonly kind: "recovered";
      readonly recovery: Extract<CoveredRecovery, { kind: "recovered" }>;
      readonly error?: never;
    }
  | { readonly kind: "held" | "failed"; readonly error: string };
export type HideResult = HideEvidence & HideConclusion;

export interface HideOptions {
  readonly signal: AbortSignal;
  readonly threatContext: ResponseContext;
  readonly recoverTo: number;
  readonly maximumMs: number;
  readonly blockNames?: readonly string[];
  readonly unsafe?: () => string | null;
  readonly holdWhile?: () => boolean;
  readonly firstWallDirection?: Vec3;
}

function solid(block: WorldBlock | null): block is WorldBlock {
  return block?.boundingBox === "block";
}

function diggable(block: WorldBlock | null): block is WorldBlock {
  return solid(block) && block.name !== "bedrock" && block.hardness !== null && block.hardness >= 0;
}

export const SHAFT_DIG_LIMIT_MS = 1500;

function openToLiquid(bot: Bot, cell: Vec3): boolean {
  return PROTECTION_SIDES.some((side) => {
    const name = bot.blockAt(cell.plus(side))?.name;
    return name === "lava" || name === "water";
  });
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function shell(feet: Vec3): readonly Vec3[] {
  return protectionShell(feet, [feet]);
}

export function enclosedInPlace(bot: Bot, blockNames?: readonly string[]): boolean {
  return shell(shelterFeet(bot)).every((cell) => {
    const block = bot.blockAt(cell);
    return fullProtectionBlock(block) && (!blockNames || blockNames.includes(block!.name));
  });
}

function shelterIntruder(bot: Bot, context: ResponseContext): Entity | null {
  for (const id in bot.entities) {
    const entity = bot.entities[id];
    if (entity?.name === "ender_dragon") continue;
    if (!isThreat(bot, entity, context)) continue;
    const delta = entity.position.minus(bot.entity.position);
    const feet = shelterFeet(bot);
    if (
      delta.y >= -1 &&
      delta.y <= SHAFT_REACH &&
      [feet, feet.offset(0, 1, 0), ...shell(feet)].some((cell) => cellIntersectsBody(cell, entity))
    )
      return entity;
  }
  return null;
}

function sidesByThreat(bot: Bot, context: ResponseContext): readonly Vec3[] {
  let nearest: Entity | null = null;
  for (const id in bot.entities) {
    const entity = bot.entities[id];
    if (!isThreat(bot, entity, context)) continue;
    if (
      !nearest ||
      entity.position.distanceTo(bot.entity.position) < nearest.position.distanceTo(bot.entity.position)
    ) {
      nearest = entity;
    }
  }
  if (!nearest) return SIDES;
  const toward = nearest.position.minus(bot.entity.position);
  return [...SIDES].sort((left, right) => right.dot(toward) - left.dot(toward));
}

export async function hideInPlace(bot: Bot, options: HideOptions): Promise<HideResult> {
  const { signal, threatContext } = options;
  const policy = threatContext.policy;
  const waitForTicks = (ticks: number) => waitForPhysicsTicks(bot, ticks, signal);
  const holdGuard = async (ticks: number) => {
    const guardWanted = itemUse.shieldRaised;
    let replacementFailures = 0;
    for (let tick = 0; tick < ticks; tick++) {
      signal.throwIfAborted();
      const intruder = shelterIntruder(bot, threatContext);
      if (intruder) await bot.lookAt(shieldFacing(bot, intruder, threatContext.resolvedIds), true);
      await waitForTicks(1);
      if (guardWanted && !holdsShield(bot)) {
        itemUse.invalidateShield();
        const spare = policy.shield && bot.inventory.items().find(item => item.name === "shield");
        if (spare && replacementFailures < 3) {
          try { await ensureOffHandShield(bot, spare); }
          catch {
            signal.throwIfAborted();
            if (++replacementFailures < 3) tick--;
            continue;
          }
          signal.throwIfAborted();
          if (policy.shield && holdsShield(bot)) {
            itemUse.activateShield();
            await holdGuard(SHIELD_READY_TICKS);
          }
        }
      }
    }
  };
  const itemUse = new CombatItemUse(bot, holdGuard);
  using _releaseGuard = { [Symbol.dispose]: () => itemUse.lowerShield() };
  const centerShelterCell = async (cell: Vec3): Promise<boolean> => {
    const interrupted = new AbortController();
    const observe = () => {
      if (shelterIntruder(bot, threatContext)) interrupted.abort();
    };
    bot.on("physicsTick", observe);
    try {
      return await centerOnCell(
        {
          ...steeringPortFor(bot, (control, state) => bot.setControlState(control, state)),
          waitForTick: () => waitForTicks(1),
        },
        cell,
        AbortSignal.any([signal, interrupted.signal]),
      );
    } catch (cause) {
      signal.throwIfAborted();
      if (!interrupted.signal.aborted) throw cause;
      return false;
    } finally {
      bot.off("physicsTick", observe);
    }
  };
  bot.clearControlStates();
  bot.deactivateItem();
  const enclosed = enclosedInPlace(bot, options.blockNames);
  const blocks = () => countCapBlocks(bot, options.blockNames);
  const unsafe = () => options.unsafe?.() ?? null;
  const constructionDeadline = Date.now() + options.maximumMs;
  let dug = 0;
  let walled = 0;
  let capped = false;
  let ate: string | null = null;
  let swings = 0;
  let recovery: CoveredRecovery | null = null;
  let refusal: string | null = null;
  const done = (conclusion: HideConclusion): HideResult => ({
    recovery,
    dug,
    walled,
    capped,
    enclosed,
    ate,
    swings,
    healthAfter: bot.health,
    hungerAfter: bot.food,
    ...conclusion,
  });

  const seal = async (cell: Vec3): Promise<boolean> => {
    try {
      if (!policy.terrain.place) {
        refusal ??= "Combat placement prohibited by policy";
        return false;
      }
      itemUse.lowerShield();
      const built = await buildProtection(bot, [cell], {
        signal, mayContinue: unsafe, terrain: policy.terrain, blockNames: options.blockNames, clearPartialWalls: true,
      });
      if (built.kind === "blocked") refusal ??= `${cell.x},${cell.y},${cell.z}: ${built.reason}`;
      return built.placed.length > 0;
    } catch (cause) {
      signal.throwIfAborted();
      refusal ??= `${cell.x},${cell.y},${cell.z}: ${message(cause)}`;
      return false;
    }
  };

  const repelIntruder = async (intruder: Entity): Promise<void> => {
    signal.throwIfAborted();
    if (!policy.melee) throw new Error("[COMBAT_CONSTRAINED] Shelter contact defence requires prohibited melee.");
    const loadout = selectMeleeLoadout(permittedCombatItems(combatItemsForTarget(bot, intruder), policy));
    const changedWeapon = bot.heldItem?.name !== loadout.weapon?.name;
    const shieldChanged = await equipCombatLoadout(bot, loadout, { tolerateShieldFailure: true, signal });
    signal.throwIfAborted();
    if (shieldChanged || changedWeapon || !bot.usingHeldItem) itemUse.invalidateShield();
    if (loadout.shield && holdsShield(bot)) await itemUse.raiseShield();
    if (changedWeapon) await holdGuard(loadout.cooldownTicks);
    await bot.lookAt(intruder.position.offset(0, intruder.height / 2, 0), true);
    signal.throwIfAborted();
    if (!isThreat(bot, intruder, threatContext) || shelterIntruder(bot, threatContext)?.id !== intruder.id) return;
    if (!canMeleeTarget(bot, intruder) || (bot.heldItem?.name.endsWith("_sword") && hasSweepBystander(bot, intruder))) {
      await waitForTicks(1);
      return;
    }
    bot.attack(intruder);
    swings += 1;
    if (loadout.shield && holdsShield(bot)) itemUse.activateShield();
    await holdGuard(loadout.cooldownTicks);
  };

  const constructionChanged = (origin: Vec3): boolean =>
    !bot.entity.onGround ||
    !shelterFeet(bot).equals(origin) ||
    (blocks() > 0 &&
      (Math.abs(bot.entity.position.x - origin.x - 0.5) + bot.entity.width / 2 > 0.5 ||
        Math.abs(bot.entity.position.z - origin.z - 0.5) + bot.entity.width / 2 > 0.5)) ||
    shelterIntruder(bot, threatContext) !== null;

  let steppedOntoSupport = false;
  let partialShellRetries = 0;
  construction: while (!enclosed) {
    signal.throwIfAborted();
    if (Date.now() >= constructionDeadline)
      return done({ kind: "failed", error: "The shelter construction allowance expired before enclosure was verified." });
    const hazard = unsafe();
    if (hazard) return done({ kind: "failed", error: hazard });
    if (!permitsHide(policy, recoveryAvailable(bot, threatContext.food)))
      return done({ kind: "failed", error: "[COMBAT_CONSTRAINED] Hiding is no longer permitted." });
    const intruder = shelterIntruder(bot, threatContext);
    if (intruder) {
      await repelIntruder(intruder);
      continue;
    }
    if (!bot.entity.onGround) {
      await waitForTicks(1);
      continue;
    }
    let descended = 0;
    const sides = options.firstWallDirection
      ? [...SIDES].sort((a, b) => b.dot(options.firstWallDirection!) - a.dot(options.firstWallDirection!))
      : sidesByThreat(bot, threatContext);
    const wallFirst = blocks() >= WALL_IN_BLOCKS || walled > 0 || capped;
    for (let step = 0; step < HIDE_DEPTH && !wallFirst && policy.terrain.dig; step += 1) {
      signal.throwIfAborted();
      const standing = shelterFeet(bot);
      const below = bot.blockAt(standing.offset(0, -1, 0));
      const under = bot.blockAt(standing.offset(0, -2, 0));
      if (!diggable(below) || !solid(under) || openToLiquid(bot, standing.offset(0, -1, 0))) break;
      const centered = await centerShelterCell(standing);
      if (shelterIntruder(bot, threatContext)) continue construction;
      if (!centered) return done({ kind: "failed", error: "The bot could not centre over the shelter shaft" });
      const tool = selectHarvestTool(bot, below);
      if (dryGroundedDigTime(bot, below, tool) > SHAFT_DIG_LIMIT_MS) break;
      itemUse.lowerShield();
      if (tool && bot.heldItem?.name !== tool.name) await bot.equip(tool, "hand");
      signal.throwIfAborted();
      if (constructionChanged(standing)) continue construction;
      try {
        await bot.dig(below, true);
      } catch {
        signal.throwIfAborted();
        break;
      }
      const landedBelow = () => bot.entity.onGround && bot.entity.position.y <= standing.y - 0.5;
      for (let waited = 0; waited < DESCENT_TICKS && !landedBelow(); waited += 1) {
        await waitForTicks(1);
      }
      dug += 1;
      descended += 1;
      if (!landedBelow()) {
        return done({
          kind: "failed",
          error: `Dug at ${below.position}, but the bot did not land below the shaft opening`,
        });
      }
    }

    const feet = shelterFeet(bot);
    if (descended === 0) {
      const supportedCenter = (cell: Vec3) =>
        bot.blockAt(cell.offset(0, -1, 0))?.shapes.some(
          ([minX, , minZ, maxX, maxY, maxZ]) =>
            minX <= 0.5 &&
            maxX >= 0.5 &&
            minZ <= 0.5 &&
            maxZ >= 0.5 &&
            Math.abs(cell.y - 1 + maxY - bot.entity.position.y) < 0.001,
        ) ?? false;
      if (blocks() > 0 && !supportedCenter(feet)) {
        const holding = footprintCells(bot).find(
          (cell) => !cell.equals(feet) && supportedCenter(cell) && bot.blockAt(cell)?.boundingBox === "empty",
        );
        if (holding && !steppedOntoSupport) {
          steppedOntoSupport = true;
          if (await centerShelterCell(holding)) continue construction;
        }
        return done({ kind: "failed", error: "The shelter cell has no solid floor to centre on" });
      }
      const centered = blocks() === 0 || (await centerShelterCell(feet));
      if (!bot.entity.onGround || !shelterFeet(bot).equals(feet) || shelterIntruder(bot, threatContext))
        continue construction;
      if (!centered) return done({ kind: "failed", error: "The bot could not centre inside the shelter walls" });
      if (constructionChanged(feet)) continue construction;
      for (const side of sides) {
        const lower = feet.plus(side);
        signal.throwIfAborted();
        if (constructionChanged(feet)) continue construction;
        if (!solid(bot.blockAt(lower)) && !findPlacementSupport(bot, lower)) {
          if (await seal(lower.offset(0, -1, 0))) walled += 1;
        }
        for (const level of [0, 1]) {
          signal.throwIfAborted();
          if (constructionChanged(feet)) continue construction;
          if (await seal(lower.offset(0, level, 0))) walled += 1;
        }
        if (!capped && solid(bot.blockAt(lower.offset(0, 1, 0)))) {
          if (constructionChanged(feet)) continue construction;
          if (await seal(lower.offset(0, 2, 0))) walled += 1;
          if (constructionChanged(feet)) continue construction;
          capped = await seal(feet.offset(0, 2, 0));
        }
      }
    }
    if (descended >= 2 || walled > 0) {
      const cap = feet.offset(0, 2, 0);
      if (descended < 2) {
        for (const side of sides) {
          signal.throwIfAborted();
          if (constructionChanged(feet)) continue construction;
          const eave = cap.plus(side);
          if (solid(bot.blockAt(eave))) break;
          if (await seal(eave)) {
            walled += 1;
            break;
          }
        }
      }
      if (constructionChanged(feet)) continue construction;
      capped = (await seal(cap)) || capped;
      if (descended === 0 && solid(bot.blockAt(cap))) {
        for (const side of sides) {
          if (constructionChanged(feet)) continue construction;
          const lower = feet.plus(side);
          const upper = lower.offset(0, 1, 0);
          if (solid(bot.blockAt(lower)) && solid(bot.blockAt(upper))) continue;
          signal.throwIfAborted();
          if (!solid(bot.blockAt(upper)) && !findPlacementSupport(bot, upper)) {
            if (await seal(cap.plus(side))) walled += 1;
          }
          if (constructionChanged(feet)) continue construction;
          if (!solid(bot.blockAt(upper)) && (await seal(upper))) walled += 1;
          if (constructionChanged(feet)) continue construction;
          if (!solid(bot.blockAt(lower)) && (await seal(lower))) walled += 1;
        }
      }
    }
    if (descended === 0 && walled === 0 && !capped) {
      return done({
        kind: "failed",
        error: refusal
          ? `Nothing below the bot could be dug, and the first placement was refused at ${refusal}`
          : "Nothing below the bot could be dug and no block could be placed around it",
      });
    }
    if ((options.holdWhile || partialShellRetries++ < PARTIAL_SHELL_RETRIES) && (walled > 0 || capped) && !enclosedInPlace(bot, options.blockNames) &&
      unsafe() === null && Date.now() < constructionDeadline) {
      await waitForTicks(1);
      continue construction;
    }
    break;
  }

  if (!enclosedInPlace(bot, options.blockNames)) {
    return done({ kind: "failed", error: `The shelter is still open${refusal ? `: ${refusal}` : ""}` });
  }

  itemUse.lowerShield();
  recovery = await recoverUnderCover(bot, {
    signal,
    recoverTo: options.recoverTo,
    maximumMs: options.maximumMs,
    survival: threatContext.survival,
    policy: () => ({ combat: threatContext.policy, food: threatContext.food }),
    isProtected: () => enclosedInPlace(bot, options.blockNames) && unsafe() === null,
    holdWhile: options.holdWhile,
    defendIntruder: async () => {
      const intruder = shelterIntruder(bot, threatContext);
      if (intruder) await repelIntruder(intruder);
    },
    releaseItemUse: () => itemUse.lowerShield(),
    wait: waitForTicks,
  });
  ate = recovery.ate;
  switch (recovery.kind) {
    case "exposed":
      return done({ kind: "failed", error: "The shelter became exposed or unsafe during recovery." });
    case "held":
      return done({ kind: "held", error: recovery.reason });
    case "recovered":
      return done({ kind: "recovered", recovery });
  }
}
