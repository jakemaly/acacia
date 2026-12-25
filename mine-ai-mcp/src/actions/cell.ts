import type { z } from "zod";

export function wholeCell(message: string) {
  return (value: { x?: number; y?: number; z?: number }, context: z.RefinementCtx) => {
    const given = [value.x, value.y, value.z].filter((axis) => axis !== undefined).length;
    if (given !== 0 && given !== 3) context.addIssue({ code: "custom", message });
  };
}
