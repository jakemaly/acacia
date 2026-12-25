import { AIR_COAST_TICKS, COAST_TICKS, PLAYER_HALF_WIDTH, stoppingDistance } from "../../world/player-physics.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { horizontalControlsToward } from "./local-steering.js";
import { navigationFeet } from "../world/block-geometry.js";
import { type BlockPosition, type Position3, blockPosition, samePosition } from "../world/world.js";
import { WaterMovementController } from "./water-movement-controller.js";

export type MovementExecution = Readonly<{
  swimDepth?: number;
  swimGrounded?: boolean;
  end: "settled" | "continuous";
  stepUpHeadBonkClear?: boolean;
  gapTakeoffPosition?: number;
}>;

export interface MovementSnapshot {
  readonly position: Position3;
  readonly velocity: Position3;
  readonly onGround: boolean;
  readonly isInWater: boolean;
  readonly climbing: boolean;
  readonly yaw: number;
}

export type MovementControl = "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak";

export type MovementControlIntent = Readonly<Record<MovementControl, boolean>>;

export type MovementTick =
  | {
      readonly kind: "running";
      readonly controls: MovementControlIntent;
      readonly steeringTarget?: Position3;
    }
  | { readonly kind: "arrived"; readonly arrival: BlockPosition }
  | { readonly kind: "failed" };

export const releasedControls: MovementControlIntent = {
  forward: false,
  back: false,
  left: false,
  right: false,
  jump: false,
  sprint: false,
  sneak: false,
};

export function recenterControls(
  snapshot: MovementSnapshot,
  target: Position3,
  tolerance: number,
  coastTicks = COAST_TICKS,
): MovementControlIntent {
  const coasted = {
    x: snapshot.position.x + snapshot.velocity.x * coastTicks,
    y: snapshot.position.y,
    z: snapshot.position.z + snapshot.velocity.z * coastTicks,
  };
  if (Math.hypot(target.x - coasted.x, target.z - coasted.z) <= tolerance) return releasedControls;
  return {
    ...releasedControls,
    ...horizontalControlsToward({ position: coasted, yaw: snapshot.yaw }, target, 0.05),
  };
}

function running(controls: MovementControlIntent, steeringTarget: Position3 | undefined): MovementTick {
  return steeringTarget ? { kind: "running", controls, steeringTarget } : { kind: "running", controls };
}

export interface MovementController {
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  advance(snapshot: MovementSnapshot): MovementTick;
  cancel(snapshot: MovementSnapshot): "stopped" | "settling";
}

type GapMotion = Readonly<{
  projected: number;
}>;

type GapPhase =
  | { readonly kind: "settling" }
  | { readonly kind: "approaching" }
  | { readonly kind: "launching" }
  | { readonly kind: "airborne" }
  | { readonly kind: "landed"; readonly atTick: number };

function observedArrival(
  position: Position3,
  arrivals: readonly BlockPosition[],
  onGround: boolean,
): BlockPosition | undefined {
  const cell = blockPosition(position);
  return arrivals.find(
    (arrival) =>
      samePosition(arrival, cell) ||
      (onGround &&
        cell.x === arrival.x &&
        cell.z === arrival.z &&
        position.y >= arrival.y - 0.5 &&
        position.y < arrival.y),
  );
}

class PlannedMovementController implements MovementController {
  #cancelling = false;
  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    if (snapshot.isInWater || snapshot.climbing) return "stopped";
    const coast = blockPosition({
      ...snapshot.position,
      x: snapshot.position.x + snapshot.velocity.x * COAST_TICKS,
      z: snapshot.position.z + snapshot.velocity.z * COAST_TICKS,
    });
    if (snapshot.onGround && [this.step.from, ...this.step.validArrivals].some((at) => samePosition(at, coast)))
      return "stopped";
    this.#cancelling = true;
    return "settling";
  }
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  readonly #target: Position3;
  readonly #start: Position3;
  readonly #horizontalDistance: number;
  readonly #direction: { readonly x: number; readonly z: number } | null;
  readonly #movementDeadline: number;
  #controls: MovementControlIntent;
  #lastMotionTick = 0;
  #tick = 0;
  #approachReleased = false;
  #stepUpJumpRearmed = false;
  #water: WaterMovementController | null = null;

  constructor(
    readonly step: PlannedStep,
    start: MovementSnapshot,
    readonly execution: MovementExecution,
    readonly waterRise: number,
  ) {
    const move = step.operations.find(
      (operation): operation is Extract<PlannedOperation, { kind: "move" }> => operation.kind === "move",
    );
    if (!move) throw new Error(`Step ${step.id} has no movement operation.`);
    this.#target = move.target;
    this.#start = { x: step.from.x + 0.5, y: start.position.y, z: step.from.z + 0.5 };
    this.#horizontalDistance = Math.hypot(this.#target.x - this.#start.x, this.#target.z - this.#start.z);
    this.#direction =
      this.#horizontalDistance === 0
        ? null
        : {
            x: (this.#target.x - this.#start.x) / this.#horizontalDistance,
            z: (this.#target.z - this.#start.z) / this.#horizontalDistance,
          };
    this.#movementDeadline = Math.ceil(step.cost.expectedTicks) + 100;
    this.aim =
      step.kind === "drop"
        ? {
            x: (step.from.x + 0.5) * 0.17 + this.#target.x * 0.83,
            y: this.#target.y + 1,
            z: (step.from.z + 0.5) * 0.17 + this.#target.z * 0.83,
          }
        : { x: this.#target.x, y: this.#target.y + 1, z: this.#target.z };
    const initialControls: MovementControlIntent = {
      forward: this.#direction !== null,
      back: false,
      left: false,
      right: false,
      jump: step.kind === "climb" ? step.to.y > step.from.y : step.kind === "step_up" || step.kind === "pillar",
      sprint: step.kind === "sprint" || step.kind === "sprint_jump",
      sneak: false,
    };
    this.initialControls =
      step.kind === "step_up"
        ? this.#stepUpControls(start)
        : step.kind === "climb" && step.to.y > step.from.y
          ? this.#upwardClimbControls(start)
          : initialControls;
    this.#controls = this.initialControls;
  }

  #upwardClimbControls(snapshot: MovementSnapshot): MovementControlIntent {
    return {
      ...recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS),
      jump: true,
    };
  }

  #projected(snapshot: MovementSnapshot): number {
    if (!this.#direction) return 0;
    return (
      (snapshot.position.x - this.#start.x) * this.#direction.x +
      (snapshot.position.z - this.#start.z) * this.#direction.z
    );
  }

  #steeringTarget(snapshot: MovementSnapshot): Position3 | undefined {
    if (!this.#direction) return undefined;
    return this.#horizontalDistance - this.#projected(snapshot) > PLAYER_HALF_WIDTH ? this.#target : undefined;
  }

  #stepUpControls(snapshot: MovementSnapshot): MovementControlIntent {
    if (!this.#direction) {
      return { ...releasedControls, jump: snapshot.position.y < this.#target.y };
    }
    const forwardSpeed = snapshot.velocity.x * this.#direction.x + snapshot.velocity.z * this.#direction.z;
    const remaining = this.#horizontalDistance - this.#projected(snapshot);
    const coast = Math.max(0, forwardSpeed) * COAST_TICKS;
    if (remaining < -0.08 && !snapshot.onGround) return recenterControls(snapshot, this.#target, 0.08);
    const perpendicular = { x: -this.#direction.z, z: this.#direction.x };
    const sideDistance = Math.abs(
      (snapshot.position.x - this.#start.x) * perpendicular.x + (snapshot.position.z - this.#start.z) * perpendicular.z,
    );
    const lateralMotion = snapshot.velocity.x * perpendicular.x + snapshot.velocity.z * perpendicular.z;
    const alignedForConstrainedJump = remaining <= 1.2 && sideDistance <= 0.2 && Math.abs(lateralMotion) <= 0.1;
    return {
      ...releasedControls,
      forward: remaining > Math.max(0.08, coast),
      jump:
        snapshot.position.y < this.#target.y &&
        (this.execution.stepUpHeadBonkClear !== false || alignedForConstrainedJump),
    };
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    const { position } = snapshot;
    if (snapshot.isInWater || this.#water) {
      this.#water ??= new WaterMovementController(this.step, snapshot, this.execution, this.waterRise);
      return this.#water.advance(snapshot);
    }
    const mustSettle =
      this.#cancelling ||
      this.execution.end === "settled" ||
      (this.step.kind === "drop" && this.step.validArrivals.length === 1);
    const supported = snapshot.onGround || snapshot.isInWater;
    const settled =
      this.step.kind === "step_up"
        ? supported
        : !mustSettle || this.step.kind === "swim" || this.step.kind === "climb" || supported;
    const slidingDownClimbable =
      this.step.kind === "drop" && snapshot.climbing && !snapshot.onGround && position.y > this.#target.y + 0.05;
    const arrival = slidingDownClimbable
      ? undefined
      : observedArrival(position, this.step.validArrivals, snapshot.onGround);
    const horizontalMotion = Math.hypot(snapshot.velocity.x, snapshot.velocity.z);
    const motion = Math.hypot(snapshot.velocity.x, snapshot.velocity.y, snapshot.velocity.z);
    if (motion > 0.01) this.#lastMotionTick = this.#tick;
    if (this.step.kind === "climb" && this.step.to.y > this.step.from.y) {
      const cell = blockPosition(position);
      if (!snapshot.climbing && (cell.x !== this.step.from.x || cell.z !== this.step.from.z)) {
        return { kind: "failed" };
      }
      this.#controls = this.#upwardClimbControls(snapshot);
    }
    const hanging =
      !snapshot.onGround && snapshot.climbing && (this.step.kind === "walk" || this.step.kind === "sprint");
    if (arrival && settled && (!mustSettle || horizontalMotion <= 0.03)) {
      return { kind: "arrived", arrival };
    }
    if (this.step.kind === "climb" && this.step.to.y < this.step.from.y) {
      if (snapshot.onGround && !snapshot.climbing && position.y < this.#target.y - 0.5) return { kind: "failed" };
      this.#controls = snapshot.onGround
        ? {
            ...releasedControls,
            ...horizontalControlsToward({ position, yaw: snapshot.yaw }, this.#target, 0),
          }
        : recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS);
    }
    if (this.#direction) {
      const projected = this.#projected(snapshot);
      if (
        !hanging &&
        this.step.kind !== "drop" &&
        this.step.kind !== "step_up" &&
        projected > this.#horizontalDistance + 1
      ) {
        return { kind: "failed" };
      }
      const reachedDropEdge =
        this.step.kind === "drop" &&
        projected >= Math.max(0, this.#horizontalDistance - 0.5) &&
        (this.step.from.y - this.step.to.y <= 1 || position.y < this.#start.y - 0.5);
      const passedDrop = this.step.kind === "drop" && projected > this.#horizontalDistance + 1;
      const forwardSpeed = snapshot.velocity.x * this.#direction.x + snapshot.velocity.z * this.#direction.z;
      const reachedBrakingPoint =
        (this.step.kind !== "drop" || this.step.validArrivals.length === 1) &&
        projected >= this.#horizontalDistance - stoppingDistance({ x: Math.max(0, forwardSpeed), y: 0, z: 0 });
      if (mustSettle && !this.#approachReleased && (reachedDropEdge || passedDrop || reachedBrakingPoint)) {
        this.#controls = releasedControls;
        this.#approachReleased = true;
      }
      if (this.step.kind === "step_up") this.#controls = this.#stepUpControls(snapshot);
    }
    if (
      this.#approachReleased &&
      this.step.kind === "drop" &&
      snapshot.onGround &&
      position.y >= this.step.from.y - 0.05 &&
      horizontalMotion < 0.02 &&
      !arrival
    ) {
      this.#controls = { ...releasedControls, forward: true };
      this.#approachReleased = false;
    }
    if (this.#approachReleased && this.step.kind === "drop") {
      this.#controls = snapshot.onGround ? releasedControls : recenterControls(snapshot, this.#target, 0.15);
    }
    if (hanging) this.#controls = recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS);
    const stopped = settled && this.#tick - this.#lastMotionTick >= 5;
    if (
      stopped &&
      this.step.kind === "step_up" &&
      !this.#stepUpJumpRearmed &&
      snapshot.onGround &&
      position.y < this.#target.y - 0.5
    ) {
      this.#controls = { ...this.#stepUpControls(snapshot), jump: false };
      this.#stepUpJumpRearmed = true;
      this.#lastMotionTick = this.#tick;
      this.#tick += 1;
      return running(this.#controls, this.#steeringTarget(snapshot));
    }
    this.#tick += 1;
    if (stopped || this.#tick >= this.#movementDeadline) return { kind: "failed" };
    return running(
      slidingDownClimbable ? { ...this.#controls, forward: false, sprint: false } : this.#controls,
      this.#steeringTarget(snapshot),
    );
  }
}

class GapController implements MovementController {
  #cancelling = false;
  cancel(snapshot: MovementSnapshot): "stopped" | "settling" {
    if (this.#phase.kind === "settling") return "stopped";
    if (this.#phase.kind === "approaching") {
      const coast = blockPosition({
        ...snapshot.position,
        x: snapshot.position.x + snapshot.velocity.x * COAST_TICKS,
        z: snapshot.position.z + snapshot.velocity.z * COAST_TICKS,
      });
      if (snapshot.onGround && samePosition(coast, this.step.from)) return "stopped";
    }
    this.#cancelling = true;
    return "settling";
  }
  readonly aim: Position3;
  readonly initialControls: MovementControlIntent;
  readonly #target: Position3;
  readonly #start: Position3;
  readonly #direction: { readonly x: number; readonly z: number } | null;
  readonly #span: number;
  readonly #rises: boolean;
  readonly #sprints: boolean;
  readonly #movementDeadline: number;
  #phase: GapPhase;
  #lastMotionTick = 0;
  #tick = 0;

  constructor(
    readonly step: PlannedStep,
    start: MovementSnapshot,
    readonly execution: MovementExecution,
  ) {
    const move = step.operations.find(
      (operation): operation is Extract<PlannedOperation, { kind: "move" }> => operation.kind === "move",
    );
    if (!move) throw new Error(`Step ${step.id} has no movement operation.`);
    this.#target = move.target;
    this.#start = { x: step.from.x + 0.5, y: step.from.y, z: step.from.z + 0.5 };
    const dx = this.#target.x - this.#start.x;
    const dz = this.#target.z - this.#start.z;
    this.#span = Math.hypot(dx, dz);
    this.#direction = this.#span === 0 ? null : { x: dx / this.#span, z: dz / this.#span };
    this.#rises = step.to.y > step.from.y;
    this.#sprints = this.#span >= 4 || this.#rises;
    this.#movementDeadline = Math.ceil(step.cost.expectedTicks) + 100;
    this.aim = { x: this.#target.x, y: this.#target.y + 1.6, z: this.#target.z };
    this.#phase = start.onGround || start.isInWater ? { kind: "approaching" } : { kind: "settling" };
    this.initialControls = this.#phase.kind === "settling" ? releasedControls : this.#advanceApproach(start);
  }

  get #flightControls(): MovementControlIntent {
    return { ...releasedControls, forward: true, sprint: this.#sprints };
  }

  #motion(snapshot: MovementSnapshot): GapMotion | null {
    if (!this.#direction) return null;
    return {
      projected:
        (snapshot.position.x - this.#start.x) * this.#direction.x +
        (snapshot.position.z - this.#start.z) * this.#direction.z,
    };
  }

  #steeringTarget(motion: GapMotion): Position3 | undefined {
    return this.#span - motion.projected > PLAYER_HALF_WIDTH ? this.#target : undefined;
  }

  #readyToTakeOff(snapshot: MovementSnapshot, motion: GapMotion): boolean {
    if (!snapshot.onGround || navigationFeet(snapshot.position, true).y < this.step.from.y) return false;
    const takeoffPosition = this.execution.gapTakeoffPosition ?? (!this.#rises && this.#span === 3 ? 0.7 : 0.5);
    return motion.projected >= takeoffPosition;
  }

  #advanceApproach(snapshot: MovementSnapshot): MovementControlIntent {
    const motion = this.#motion(snapshot);
    if (!motion) return releasedControls;
    if (!this.#readyToTakeOff(snapshot, motion)) return this.#flightControls;
    this.#phase = { kind: "launching" };
    return { ...this.#flightControls, jump: true };
  }

  advance(snapshot: MovementSnapshot): MovementTick {
    const { position } = snapshot;
    const motionState = this.#motion(snapshot);
    if (!motionState) return { kind: "failed" };
    const horizontalSpeed = Math.hypot(snapshot.velocity.x, snapshot.velocity.z);
    const motion = Math.hypot(snapshot.velocity.x, snapshot.velocity.y, snapshot.velocity.z);
    if (motion > 0.01) this.#lastMotionTick = this.#tick;

    const grounded = snapshot.onGround || snapshot.isInWater;
    if (this.#phase.kind === "settling") {
      if (position.y < this.#start.y - 0.5) return { kind: "failed" };
      if (!grounded) {
        this.#tick += 1;
        if (this.#tick - this.#lastMotionTick >= 10 || this.#tick >= this.#movementDeadline) return { kind: "failed" };
        return { kind: "running", controls: releasedControls };
      }
      this.#phase = { kind: "approaching" };
    }
    const arrival = observedArrival(position, this.step.validArrivals, snapshot.onGround);
    if (this.#phase.kind === "launching" && (!grounded || position.y > this.#start.y + 0.05))
      this.#phase = { kind: "airborne" };
    if (
      this.#phase.kind === "airborne" &&
      grounded &&
      (arrival || this.#cancelling || motionState.projected >= this.#span)
    )
      this.#phase = { kind: "landed", atTick: this.#tick };
    const stopped = (!this.#cancelling && this.execution.end === "continuous") || horizontalSpeed <= 0.05;
    const coastArrival = observedArrival(
      {
        ...position,
        x: position.x + snapshot.velocity.x * COAST_TICKS,
        z: position.z + snapshot.velocity.z * COAST_TICKS,
      },
      this.step.validArrivals,
      snapshot.onGround,
    );
    const settledArrival = arrival && coastArrival && samePosition(arrival, coastArrival);
    if (
      this.#phase.kind === "landed" &&
      stopped &&
      (this.#cancelling ? grounded : this.execution.end === "continuous" ? arrival : settledArrival)
    )
      return { kind: "arrived", arrival: arrival ?? blockPosition(position) };

    this.#tick += 1;
    if (this.#tick - this.#lastMotionTick >= 10 || this.#tick >= this.#movementDeadline) return { kind: "failed" };
    const belowTakeoff = snapshot.onGround
      ? navigationFeet(position, true).y < this.step.from.y
      : position.y < this.#start.y - 0.05;
    if (this.#phase.kind === "approaching" && belowTakeoff) return { kind: "failed" };
    const hanging = !grounded && snapshot.climbing;
    if (
      (this.#phase.kind === "launching" || this.#phase.kind === "airborne") &&
      !hanging &&
      position.y < Math.min(this.#start.y, this.#target.y) - 0.5
    )
      return { kind: "failed" };
    if (!hanging && motionState.projected > this.#span + 1) return { kind: "failed" };
    if (hanging) return running(recenterControls(snapshot, this.#target, 0.05, AIR_COAST_TICKS), undefined);

    if (this.#phase.kind === "landed") {
      if (this.#tick - this.#phase.atTick > 20) return { kind: "failed" };
      return running({ ...recenterControls(snapshot, this.#target, 0.15), sneak: snapshot.onGround }, undefined);
    }

    if (this.#phase.kind === "approaching") {
      return running(this.#advanceApproach(snapshot), this.#steeringTarget(motionState));
    }
    if (this.#phase.kind === "launching")
      return running({ ...this.#flightControls, jump: true }, this.#steeringTarget(motionState));
    if (
      this.#rises &&
      !grounded &&
      position.y >= this.#target.y &&
      motionState.projected >= this.#span - 0.5 - PLAYER_HALF_WIDTH
    )
      return running(recenterControls(snapshot, this.#target, 0.15, AIR_COAST_TICKS), undefined);
    return running(this.#flightControls, this.#steeringTarget(motionState));
  }
}

export function createMovementController(
  step: PlannedStep,
  start: MovementSnapshot,
  execution: MovementExecution,
  waterRise: number,
): MovementController {
  if (step.kind === "jump" || step.kind === "sprint_jump" || step.kind === "parkour")
    return new GapController(step, start, execution);
  if (step.kind === "swim" || start.isInWater) return new WaterMovementController(step, start, execution, waterRise);
  return new PlannedMovementController(step, start, execution, waterRise);
}
