export const DAY_LENGTH_TICKS = 24_000;
export const BEDTIME_START_TICK = 12_542;
export const BEDTIME_END_TICK = 23_458;
const TICKS_PER_SECOND = 20;

export type DayPhase = "day" | "night";

export function isBedSleepTime(timeOfDay: number): boolean {
  return timeOfDay >= BEDTIME_START_TICK && timeOfDay <= BEDTIME_END_TICK;
}

export function dayPhase(timeOfDay: number): DayPhase {
  return isBedSleepTime(timeOfDay) ? "night" : "day";
}

export function ticksUntilNight(timeOfDay: number): number {
  if (isBedSleepTime(timeOfDay)) return 0;
  return timeOfDay < BEDTIME_START_TICK
    ? BEDTIME_START_TICK - timeOfDay
    : DAY_LENGTH_TICKS - timeOfDay + BEDTIME_START_TICK;
}

export function ticksUntilDay(timeOfDay: number): number {
  return isBedSleepTime(timeOfDay) ? BEDTIME_END_TICK + 1 - timeOfDay : 0;
}

export function ticksToMinutes(ticks: number): number {
  return ticks / TICKS_PER_SECOND / 60;
}
