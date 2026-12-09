import os from "node:os";
import path from "node:path";

export type ToolResult = { content: Array<Record<string, unknown>>; isError?: boolean; [k: string]: unknown };

export const text = (s: string): ToolResult => ({ content: [{ type: "text", text: s }] });
export const json = (v: unknown): ToolResult => text(JSON.stringify(v, null, 2));
export const fail = (s: string): ToolResult => ({ content: [{ type: "text", text: s }], isError: true });

/** Expands ~ and requires an absolute path. */
export function absPath(p: string): string {
  let q = p;
  if (q === "~") q = os.homedir();
  else if (q.startsWith("~/")) q = path.join(os.homedir(), q.slice(2));
  if (!path.isAbsolute(q)) throw new Error(`Path must be absolute (or start with ~): ${p}`);
  return path.normalize(q);
}

export function truncate(s: string, max: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return { text: s, truncated: false };
  return { text: buf.subarray(0, max).toString("utf8"), truncated: true };
}
