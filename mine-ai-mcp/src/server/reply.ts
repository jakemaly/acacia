import { z } from "zod";
import type { ActionResponseInput } from "../bot-data/action-call-log.js";
import { notificationSummarySchema, type NotificationSummary } from "../bot-data/event-log.js";
import { formatNotifications } from "./notifications.js";

const rationaleSchema = z.string().trim().min(1).max(200);
const responseFormatSchema = z.enum(["markdown", "json"]).default("markdown");
export type ResponseFormat = z.output<typeof responseFormatSchema>;

export const requestMetaSchema = z.object({
  rationale: rationaleSchema.describe(
    "One sentence explaining why this action advances the current goal, based on observed facts.",
  ),
  response_format: responseFormatSchema.describe(
    "Response representation. Defaults to markdown; use json for structuredContent without duplicate text.",
  ),
});

export const undescribedRequestMetaSchema = z.object({
  rationale: rationaleSchema,
  response_format: responseFormatSchema,
});

export function replyOutputSchema(data: z.ZodType, extra: z.ZodRawShape = {}) {
  return z.strictObject({
    response: z.discriminatedUnion("format", [
      z.strictObject({ format: z.literal("markdown"), markdown: z.string() }),
      z.strictObject({ format: z.literal("json"), data }),
    ]),
    notifications: notificationSummarySchema.optional(),
    ...extra,
  });
}

export type McpReply<Data> =
  | {
      content: [{ type: "text"; text: string }];
      structuredContent: { response: { format: "markdown"; markdown: string } };
      isError: boolean;
    }
  | {
      content: [] | [{ type: "text"; text: string }];
      structuredContent: { response: { format: "json"; data: Data }; notifications: NotificationSummary };
      isError: boolean;
    };

export function mcpReply<Data>(
  format: ResponseFormat,
  reply: {
    readonly data: () => Data;
    readonly isError: boolean;
    readonly markdown: () => string;
    readonly failure: () => string;
    readonly notifications: NotificationSummary;
  },
): McpReply<Data> {
  const { isError, notifications } = reply;
  if (format === "json") {
    return {
      content: isError ? [{ type: "text", text: reply.failure() }] : [],
      structuredContent: { response: { format: "json", data: reply.data() }, notifications },
      isError,
    };
  }
  const notice = formatNotifications(notifications);
  const markdown = notice ? `${reply.markdown()}\n\n${notice}` : reply.markdown();
  return {
    content: [{ type: "text", text: markdown }],
    structuredContent: { response: { format: "markdown", markdown } },
    isError,
  };
}

export function recordReply(
  log: { recordActionResponse(response: ActionResponseInput): void },
  response: ActionResponseInput,
  toolName: string,
): void {
  try {
    log.recordActionResponse(response);
  } catch (cause) {
    const error = cause instanceof Error ? cause.stack || cause.message : String(cause);
    process.stderr.write(
      `[mine-ai-mcp] Could not record response for request ${response.requestId} (${toolName}): ${error}\n`,
    );
  }
}
