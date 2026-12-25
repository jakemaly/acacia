export type { NavigationCalculationFailure } from "./outcome.js";
export type {
  BreakBlockInPlace,
  BreakBlockInPlaceOptions,
  BreakBlockInPlaceResult,
} from "./execution/in-place-break.js";
export { setSneaking } from "../world/procedures/sneak.js";
export { enterPortal, portalApproachGoal, type PortalBlock } from "./processes/portal-entry.js";
export { createNavigationRuntime, createMovements } from "./runtime.js";
export type { NavigationRuntime } from "./runtime.js";
export { centerOnCell, horizontalControlsToward, steeringPortFor } from "./execution/local-steering.js";
export type { HorizontalSteeringOutcome, HorizontalSteeringRequest } from "./execution/local-steering.js";
export { SupportedPositionHold } from "./steering/supported-position.js";
export { hasSupportedCorridor } from "./world/block-geometry.js";
export { isPassable, isHeadPassable, isSafeSupport } from "./world/block-geometry.js";

export type { Navigate, NavigateOptions, NavigationResult } from "./navigate.js";
export { describeCalculationFailure } from "./orchestration/process-events.js";

export type { Goal } from "./goals/goal.js";
export {
  ASCENT_TICKS_PER_BLOCK,
  DESCENT_TICKS_PER_BLOCK,
  HORIZONTAL_TICKS_PER_BLOCK,
  advanceGoal,
  anyGoal,
  customGoal,
  exactBlockGoal,
  headOutOfLiquidGoal,
  itemPickupGoal,
  nearEntityGoal,
  nearGoal,
  nearXzGoal,
  occupyGoal,
  safeFromEntitiesGoal,
} from "./goals/index.js";
export { packKey, type BlockPosition, type WorldView } from "./world/world.js";

export { TERRAIN_BREAK_PENALTY } from "./mineflayer/movement-policy.js";
export { observeMineflayerBlock } from "./mineflayer/world.js";
export type { MineflayerBlock } from "./mineflayer/world.js";
export type { MovementPolicy } from "./movements/policy.js";
export type { StepField, StepFieldProvider } from "./step-field.js";

export type { NavigationEvent } from "./telemetry/index.js";

export { canOccupyWater } from "./mineflayer/water.js";
export { risingSurface } from "./world/swimming.js";

export { canAccessLiquid, liquidAccessGoal } from "./goals/liquid-access.js";
