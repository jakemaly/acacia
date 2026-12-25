import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export class ReferenceToolCatalogue {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(private readonly server: McpServer) {}

  readonly registerTool: McpServer["registerTool"] = (name, config, callback) => {
    const tool = this.server.registerTool(name, config, callback);
    this.tools.set(name, tool);
    return tool;
  };

  publish(): void {
    if (this.tools.size === 0) return;
    this.server.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...this.tools].filter(([, tool]) => tool.enabled).map(([name, tool]): Tool => {
        if (!(tool.inputSchema instanceof z.ZodObject) || !(tool.outputSchema instanceof z.ZodObject)) {
          throw new Error(`Minecraft tool ${name} must have Zod object input and output schemas.`);
        }
        return {
          name,
          title: tool.title,
          description: tool.description,
          inputSchema: z.toJSONSchema(tool.inputSchema, { target: "draft-7", io: "input" }) as Tool["inputSchema"],
          outputSchema: z.toJSONSchema(tool.outputSchema, {
            target: "draft-7", io: "output", reused: "ref",
          }) as Tool["outputSchema"],
          annotations: tool.annotations,
          execution: tool.execution,
          _meta: tool._meta,
        };
      }),
    }));
  }
}
