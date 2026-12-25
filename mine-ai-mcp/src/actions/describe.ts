import type { z } from "zod";
import { ACTION_CATALOG } from "./catalog.js";
import { CANCEL_ACTION_DESCRIPTION, cancelActionInputSchema, submissionMetadataSchema, WAIT_FOR_ACTION_DESCRIPTION, waitForActionInputSchema } from "./async-control.js";

export interface ActionToolDescription {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly debugOnly: boolean;
  readonly foreground: boolean;
}

export function describeActionTools(): readonly ActionToolDescription[] {
  return Object.freeze([
    ...ACTION_CATALOG.map(({ name, description, inputSchema, foreground, debugOnly }) => ({
      name,
      description,
      inputSchema: foreground ? inputSchema.safeExtend(submissionMetadataSchema.shape) : inputSchema,
      debugOnly,
      foreground,
    })),
    asyncTool("cancel_foreground_action", CANCEL_ACTION_DESCRIPTION, cancelActionInputSchema),
    asyncTool("wait_for_action", WAIT_FOR_ACTION_DESCRIPTION, waitForActionInputSchema),
  ]);
}

function asyncTool(name: string, description: string, inputSchema: z.ZodObject): ActionToolDescription {
  return { name, description, inputSchema, debugOnly: false, foreground: false };
}
