import { Vec3 } from "vec3";

export function fitsDragonShot(
  intercept: Vec3, bodyCenter: Vec3, velocity: Vec3, previousVelocity: Vec3,
  flightTicks: number, margin: number,
): boolean {
  const acceleration = velocity.minus(previousVelocity).scaled(1 / 3);
  const predictions = [
    bodyCenter.plus(velocity.scaled(flightTicks)),
    bodyCenter.plus(previousVelocity.scaled(flightTicks)),
    bodyCenter.plus(velocity.scaled(flightTicks)).plus(acceleration.scaled(0.5 * flightTicks ** 2)),
  ];
  return predictions.every(center => Math.abs(intercept.x - center.x) <= 2.5 - margin &&
    Math.abs(intercept.z - center.z) <= 2.5 - margin && Math.abs(intercept.y - center.y) <= 1.5 - margin);
}
