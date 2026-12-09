import type { ZodRawShape } from "zod";
import type { ToolResult } from "./helpers.js";

export interface ToolAnnotationsFull {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: ToolAnnotationsFull;
  handler: (args: any) => Promise<ToolResult>;
}
