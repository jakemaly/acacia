import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { DragonShotObservation } from "../perception/combat/dragon-shot.js";
import type { PerchObservation } from "../perception/combat/perch.js";
import type { CombatPolicy } from "../policy/combat/contract.js";
import { type CombatPositionPlan } from "../positioning/combat/geometry.js";
import type { Position3 } from "../../utils/index.js";
import { SurvivalPolicyState } from "../state/survival-policy.js";
import { type CombatExecutionSnapshot } from "./execution.js";
import { type CombatHandoff } from "./handoff.js";
import type { CombatProgressChange } from "./progress.js";
import type { Facts } from "../../utils/facts.js";
import type { CrystalObservation } from "../perception/combat/crystal.js";

import type { CombatStyle } from "../weapons/equipment.js";
import type { EndCombatResult } from "./end/core.js";
export type CombatDecision =
  | { readonly kind: "response"; readonly evidence: Facts }
  | { readonly kind: "phase"; readonly targetId: number; readonly phase: string; readonly completedEffects: number }
  | { readonly kind: "position_rejected"; readonly targetId: number; readonly position: Vec3; readonly reason: string }
  | {
      readonly kind: "recovery";
      readonly targetId: number;
      readonly state: "started" | "recovered" | "blocked";
      readonly reason: string;
    }
  | {
      readonly kind: "engagement";
      readonly state: "started" | "ended" | CombatProgressChange;
      readonly targetId: number;
      readonly targetDistance: number | null;
      readonly execution: CombatExecutionSnapshot;
      readonly outcome: string | null;
      readonly observation: string | null;
    }
  | { readonly kind: "roof_prepared"; readonly targetId: number; readonly cell: Vec3; readonly stopped: string | null }
  | { readonly kind: "roof_provoked"; readonly targetId: number; readonly cell: Vec3; readonly plannedBlocks: number }
  | {
      readonly kind: "roof_engagement";
      readonly targetId: number;
      readonly cell: Vec3;
      readonly state: "waiting" | "hit" | "stopped";
      readonly confirmedHits: number;
      readonly noProgressTicks: number;
      readonly reason: string | null;
    }
  | {
      readonly kind: "cover_return";
      readonly targetId: number;
      readonly threatIds: readonly number[];
      readonly projectileIds: readonly number[];
      readonly targetWindingUp: boolean;
      readonly hurt: boolean;
      readonly canAttack: boolean;
      readonly failedPeeks: number;
    }
  | { readonly kind: "retarget"; readonly from: number; readonly to: number };

export interface EngageOptions {
  readonly ground?: Position3;
  readonly automaticDefense?: true;
}

export type CombatOutcome =
  | CombatResult<"died">
  | CombatResult<"target_lost">
  | CombatResult<"cancelled">
  | CombatResult<"bot_died">
  | (CombatResult<"capability_blocked"> & {
      readonly reason: "building_materials" | "ranged_weapon" | "recovery" | "policy";
      readonly observation: string;
    })
  | (CombatResult<"defence_required"> & { readonly observation: string })
  | (CombatResult<"unreachable"> & { readonly observation: string })
  | (CombatResult<"failed"> & { readonly observation: string });

export interface CombatResult<Kind extends string> {
  readonly kind: Kind;
  readonly targetId: number;
  readonly attacks: number;
  readonly stylesUsed: readonly CombatStyle[];
  readonly weaponsUsed: readonly string[];
  readonly shieldRaisedSwings: number;
  readonly projectileGuards: number;
  readonly explosions: number;
}

export type CombatEngagement = { readonly kind: "mob" | "end"; readonly targetId: number };

export interface CombatController {
  readonly policy: SurvivalPolicyState;
  resourceRefusal(target: Parameters<Bot["attack"]>[0], policy: Readonly<CombatPolicy>): string | null;
  runEnd(
    request:
      | { kind: "crystal"; targetId: number; observation: CrystalObservation }
      | { kind: "dragon_bow"; targetId: number; observation: DragonShotObservation }
      | { kind: "perch" | "prepare_perch"; targetId: number; observation: PerchObservation }
      | { kind: "evade" },
    signal: AbortSignal,
  ): Promise<EndCombatResult>;
  endDanger(): boolean;
  engage(
    targetId: number,
    signal: AbortSignal,
    movement: "pursue" | "hold",
    options?: EngageOptions,
  ): Promise<CombatOutcome>;
  stop(reason: string): Promise<void>;
  finish(signal: AbortSignal): Promise<CombatHandoff>;
  activeEngagement(): CombatEngagement | null;
  canRecover(): boolean;
  activePosition(): CombatPositionPlan | null;
  execution(): CombatExecutionSnapshot | null;
  onDecision(listener: (event: CombatDecision) => void): () => void;
}
