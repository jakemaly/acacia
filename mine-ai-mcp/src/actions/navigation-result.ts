import type { NavigationResult } from "../navigation/index.js";

export function describeNavigation(result: NavigationResult): string {
  return result.status === "completed"
    ? `completed after ${result.elapsedMs} ms`
    : `stopped after ${result.elapsedMs} ms: ${result.reason}`;
}
