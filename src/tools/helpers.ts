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

/** Decodes UTF-8 and drops an incomplete multi-byte sequence at the end. */
export function decodeUtf8(buf: Buffer): string {
  let end = buf.length;
  for (let i = end - 1; i >= 0 && i >= end - 4; i--) {
    const b = buf[i];
    if ((b & 0xc0) === 0x80) continue;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    if (need > end - i) end = i;
    break;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function truncate(s: string, max: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return { text: s, truncated: false };
  return { text: buf.subarray(0, max).toString("utf8"), truncated: true };
}
