import type { Position3 } from "../../utils/index.js";
import { stoppingDistance } from "../../world/player-physics.js";

export type HorizontalSteeringControl = "forward" | "back" | "left" | "right";

export interface HorizontalSteeringObservation {
  readonly position: Position3;
  readonly yaw: number;
}

export interface HorizontalSteeringPort {
  observe(): HorizontalSteeringObservation;
  setControl(control: HorizontalSteeringControl, state: boolean): void;
  waitForTick(): Promise<void>;
}

export interface HorizontalSteeringRequest {
  target(): Position3 | null;
  arrived(): boolean;
  readonly maximumTicks: number;
  readonly signal: AbortSignal;
}

export type HorizontalSteeringOutcome =
  | { readonly kind: "arrived" }
  | { readonly kind: "target_lost" }
  | { readonly kind: "exhausted"; readonly ticks: number };

const CONTROLS = ["forward", "back", "left", "right"] as const;
const REST_SETTLE_TICKS = 5;
const REST_SPEED = 0.03;

export async function centerOnCell(
  port: HorizontalSteeringPort,
  cell: Position3,
  signal: AbortSignal,
): Promise<boolean> {
  const center = { x: cell.x + 0.5, z: cell.z + 0.5 };
  const arrived = () => {
    const { position } = port.observe();
    return Math.hypot(position.x - center.x, position.z - center.z) <= 0.17;
  };
  const result = await driveHorizontalSteering(port, {
    target: () => ({ ...center, y: port.observe().position.y }),
    arrived,
    maximumTicks: 20,
    signal,
  });
  return result.kind === "arrived" && arrived();
}

export function steeringPortFor(
  bot: {
    readonly entity: { readonly position: Position3; readonly yaw?: number };
    setControlState(control: HorizontalSteeringControl, state: boolean): void;
    waitForTicks(ticks: number): Promise<void>;
  },
  setControl: HorizontalSteeringPort["setControl"] = (control, state) => bot.setControlState(control, state),
): HorizontalSteeringPort {
  return {
    observe: () => ({ position: bot.entity.position, yaw: bot.entity.yaw ?? 0 }),
    setControl,
    waitForTick: () => bot.waitForTicks(1),
  };
}

export function horizontalControlsToward(
  { position, yaw }: HorizontalSteeringObservation,
  target: Position3,
  brake: number,
): Readonly<Record<HorizontalSteeringControl, boolean>> {
  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  const ahead = -dx * sin - dz * cos;
  const rightward = dx * cos - dz * sin;
  return { forward: ahead > brake, back: -ahead > brake, right: rightward > brake, left: -rightward > brake };
}

async function waitForSteeringTick(port: HorizontalSteeringPort, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let abort = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([port.waitForTick(), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function waitForHorizontalRest(port: HorizontalSteeringPort, signal: AbortSignal): Promise<void> {
  let previous = { ...port.observe().position };
  for (let tick = 0; tick < REST_SETTLE_TICKS; tick += 1) {
    await waitForSteeringTick(port, signal);
    const current = port.observe().position;
    if (Math.hypot(current.x - previous.x, current.z - previous.z) <= REST_SPEED) return;
    previous = { ...current };
  }
}

export async function driveHorizontalSteering(
  port: HorizontalSteeringPort,
  request: HorizontalSteeringRequest,
): Promise<HorizontalSteeringOutcome> {
  let previous = { ...port.observe().position };
  let outcome: HorizontalSteeringOutcome = { kind: "exhausted", ticks: request.maximumTicks };
  try {
    for (let tick = 0; tick < request.maximumTicks; tick += 1) {
      request.signal.throwIfAborted();
      const { position, yaw } = port.observe();
      const velocity = { x: position.x - previous.x, y: 0, z: position.z - previous.z };
      const atTarget = request.arrived();
      if (atTarget && tick > 0 && Math.hypot(velocity.x, velocity.z) <= REST_SPEED) {
        return { kind: "arrived" };
      }

      const target = request.target();
      if (!target) {
        outcome = { kind: "target_lost" };
        break;
      }

      const brake = stoppingDistance(velocity);
      previous = { ...position };

      const controls = horizontalControlsToward({ position, yaw }, target, brake);
      for (const control of CONTROLS) port.setControl(control, !atTarget && controls[control]);
      await waitForSteeringTick(port, request.signal);
    }
  } finally {
    for (const control of CONTROLS) port.setControl(control, false);
  }

  await waitForHorizontalRest(port, request.signal);
  if (request.arrived()) return { kind: "arrived" };
  if (!request.target()) return { kind: "target_lost" };
  return outcome;
}
