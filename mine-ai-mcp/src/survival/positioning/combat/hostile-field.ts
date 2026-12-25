import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { packKey, TERRAIN_BREAK_PENALTY, type StepField, type StepFieldProvider } from "../../../navigation/index.js";
import { observedEyeHeight, type BlockRaycaster } from "../../../world/block-visibility.js";
import { entityDimensions } from "../../../world/entity-dimensions.js";
import { exposedBodyFrom, type EntityBody } from "../../../world/entity-geometry.js";
import type { HostileContext } from "../../perception/combat/context.js";
import {
  HOSTILE_CONTACT_RANGE,
  HOSTILE_OBSERVATION_RANGE,
  shouldAvoidEntity,
} from "../../perception/combat/threats.js";
import type { HostileResponse } from "../../policy/combat/response.js";
import type { NavigationPolicy } from "../../../navigation/policy.js";

interface Avoidance {
  readonly radius: number;
  readonly penalty: number;
  readonly severe?: boolean;
}

const DEFAULT_AVOIDANCE: Avoidance = { radius: HOSTILE_CONTACT_RANGE, penalty: 20 };

const ACQUISITION_RANGE = 16;
const ACQUISITION_MARGIN = HOSTILE_CONTACT_RANGE;
const AVOID_BEFORE_ACQUISITION = ACQUISITION_RANGE + ACQUISITION_MARGIN;

const AVOIDANCE_BY_SPECIES: ReadonlyMap<string, Avoidance> = new Map([
  ["creeper", { radius: AVOID_BEFORE_ACQUISITION, penalty: 50, severe: true }],
  ["piglin_brute", { radius: AVOID_BEFORE_ACQUISITION, penalty: 50, severe: true }],
  ["wither_skeleton", { radius: AVOID_BEFORE_ACQUISITION, penalty: 50, severe: true }],
  ["skeleton", { radius: AVOID_BEFORE_ACQUISITION, penalty: 30 }],
  ["blaze", { radius: AVOID_BEFORE_ACQUISITION, penalty: 30 }],
  ["ghast", { radius: AVOID_BEFORE_ACQUISITION, penalty: 30 }],
  ["zombie", DEFAULT_AVOIDANCE],
  ["husk", DEFAULT_AVOIDANCE],
  ["spider", { radius: HOSTILE_CONTACT_RANGE, penalty: 15 }],
  ["magma_cube", { radius: HOSTILE_CONTACT_RANGE, penalty: 15 }],
  ["slime", { radius: HOSTILE_CONTACT_RANGE, penalty: 15 }],
]);

export const HOSTILE_AVOIDANCE_CAP = 2 * TERRAIN_BREAK_PENALTY;
export const SEVERE_AVOIDANCE_STACK = 3;

export const HIDE_EXPOSURE_PENALTY = 20 * TERRAIN_BREAK_PENALTY;

interface FieldThreat {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly penalty: number;
  readonly severe: boolean;
  readonly body: EntityBody;
}

interface Sight {
  readonly world: BlockRaycaster;
  readonly eyeHeight: number;
}

const EYE_SAMPLES: readonly (readonly [number, number])[] = [
  [0.5, 0.5],
  [0.05, 0.05],
  [0.95, 0.05],
  [0.05, 0.95],
  [0.95, 0.95],
];

const BEYOND_BODY = 1e-3;

function bodyExit(from: Vec3, direction: Vec3, x: number, y: number, z: number): number {
  let exit = Number.POSITIVE_INFINITY;
  const axis = (position: number, step: number, min: number, max: number) => {
    if (step > 0) exit = Math.min(exit, (max - position) / step);
    else if (step < 0) exit = Math.min(exit, (min - position) / step);
  };
  axis(from.x, direction.x, x, x + 1);
  axis(from.y, direction.y, y, y + 2);
  axis(from.z, direction.z, z, z + 1);
  return exit;
}

function beyondBody(world: BlockRaycaster, x: number, y: number, z: number): BlockRaycaster {
  return {
    raycast(from, direction, range) {
      const exit = bodyExit(from, direction, x, y, z) + BEYOND_BODY;
      if (exit >= range) return null;
      return world.raycast(from.plus(direction.scaled(exit)), direction, range - exit);
    },
  };
}

function fieldOver(threats: readonly FieldThreat[], sight: Sight | null, multiplier: number): StepField {
  const seen = new Map<number, boolean>();
  const exposedAt = (x: number, y: number, z: number, from: Sight): boolean => {
    const key = packKey(x, y, z);
    let exposed = seen.get(key);
    if (exposed === undefined) {
      const world = beyondBody(from.world, x, y, z);
      exposed = threats.some((threat) => {
        const dx = x - threat.x;
        const dy = y - threat.y;
        const dz = z - threat.z;
        return (
          dx * dx + dy * dy + dz * dz < HOSTILE_OBSERVATION_RANGE * HOSTILE_OBSERVATION_RANGE &&
          EYE_SAMPLES.some(([ox, oz]) =>
            exposedBodyFrom(world, new Vec3(x + ox, y + from.eyeHeight, z + oz), threat.body),
          )
        );
      });
      seen.set(key, exposed);
    }
    return exposed;
  };
  return {
    costAt: (x, y, z) => {
      let total = 0;
      let severe = 0;
      for (const threat of threats) {
        const dx = x - threat.x;
        const dy = y - threat.y;
        const dz = z - threat.z;
        const squared = dx * dx + dy * dy + dz * dz;
        if (squared >= threat.radius * threat.radius) continue;
        total += threat.penalty * (1 - Math.sqrt(squared) / threat.radius);
        if (threat.severe) severe += 1;
      }
      const cap = HOSTILE_AVOIDANCE_CAP * Math.min(Math.max(severe, 1), SEVERE_AVOIDANCE_STACK);
      const proximity = Math.min(total, cap) * multiplier;
      return sight && exposedAt(x, y, z, sight) ? proximity + HIDE_EXPOSURE_PENALTY : proximity;
    },
    fingerprint:
      threats.map((threat) => `${threat.id}@${threat.x},${threat.y},${threat.z}`).join(";") +
      `|avoidance:${multiplier}` + (sight ? "|sight" : ""),
  };
}

export function createHostileStepFieldProvider(
  bot: Bot,
  context: HostileContext & { readonly policy: import("../../policy/combat/contract.js").CombatPolicy },
  activeResponse: () => HostileResponse["kind"] | null,
  navigationPolicy: () => Readonly<NavigationPolicy>,
): StepFieldProvider {
  return () => {
    const threats: FieldThreat[] = [];
    for (const id in bot.entities) {
      const entity = bot.entities[id];
      if (!shouldAvoidEntity(bot, entity, context)) continue;
      const avoidance = AVOIDANCE_BY_SPECIES.get(entity.name ?? "") ?? DEFAULT_AVOIDANCE;
      threats.push({
        id: entity.id,
        x: Math.floor(entity.position.x),
        y: Math.floor(entity.position.y),
        z: Math.floor(entity.position.z),
        radius: avoidance.radius,
        penalty: avoidance.penalty,
        severe: avoidance.severe === true,
        body: { position: entity.position.clone(), ...entityDimensions(bot, entity) },
      });
    }
    if (threats.length === 0) return null;
    threats.sort((left, right) => left.id - right.id);
    const sight: Sight | null =
      activeResponse() === null && bot.health < context.policy.critical_health
        ? { world: bot.world, eyeHeight: observedEyeHeight(bot.entity) }
        : null;
    return fieldOver(threats, sight, navigationPolicy().hostile_avoidance_multiplier);
  };
}
