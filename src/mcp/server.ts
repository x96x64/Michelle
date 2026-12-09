import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppCtx } from "../context.js";
import { fileTools } from "../tools/files.js";
import { fail } from "../tools/helpers.js";
import { macTools } from "../tools/mac.js";
import type { ToolDef } from "../tools/registry.js";
import { shellTools } from "../tools/shell.js";
import { systemTools } from "../tools/system.js";

export const SERVER_VERSION = "0.1.0";

export function allTools(ctx: AppCtx): ToolDef[] {
  return [...fileTools(ctx), ...shellTools(ctx), ...macTools(ctx), ...systemTools(ctx)];
}

/** Creates an MCP server instance for one client session. Every call is audited. */
export function createMcpServer(ctx: AppCtx, clientLabel: string): McpServer {
  const server = new McpServer(
    { name: "michelle", title: "Michelle", version: SERVER_VERSION },
    {
      instructions:
        "Michelle gives access to files, shell, and system controls on the owner's Mac. " +
        "Before using Claude in Chrome tools, call start_chrome so that Google Chrome is running.",
    },
  );
  for (const tool of allTools(ctx)) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations },
      async (args: any) => {
        const started = Date.now();
        let result: "ok" | "error" = "ok";
        let error: string | undefined;
        try {
          const r = await tool.handler(args ?? {});
          if (r.isError) {
            result = "error";
            const first = r.content[0] as { text?: string } | undefined;
            error = first?.text?.slice(0, 300);
          }
          return r as any;
        } catch (e: any) {
          result = "error";
          error = e?.message ?? String(e);
          return fail(`${tool.name} failed: ${error}`) as any;
        } finally {
          try {
            ctx.audit.write({ client: clientLabel, tool: tool.name, args, result, durationMs: Date.now() - started, error });
          } catch (e: any) {
            ctx.log(`Michelle audit write failed: ${e.message}`);
          }
        }
      },
    );
  }
  return server;
}
