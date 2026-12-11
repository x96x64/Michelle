import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config.js";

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

/** Resolves symbolic links of a path that may not exist yet, by resolving its nearest existing ancestor. */
async function realpathLoose(p: string, depth = 0): Promise<string> {
  if (depth > 40) throw new Error("Too many symbolic links");
  try {
    return await fs.realpath(p);
  } catch (e: any) {
    if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
  }
  const parent = path.dirname(p);
  // A dangling symbolic link still points somewhere, and creating the file would follow it.
  const link = await fs.readlink(p).catch(() => undefined);
  if (link !== undefined) return realpathLoose(path.resolve(parent, link), depth + 1);
  if (parent === p) return p;
  return path.join(await realpathLoose(parent, depth + 1), path.basename(p));
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Expands a path like absPath and, when `paths.allowedRoots` is not empty, requires the result to lie inside one of
 * the roots after resolving "~", relative segments and symbolic links. This is a guard against mistakes, not a
 * sandbox: shell and AppleScript tools can still reach any path. Returns the expanded path, not the resolved one.
 */
export async function allowedPath(config: Config, p: string): Promise<string> {
  const abs = absPath(p);
  const roots = config.paths.allowedRoots;
  if (roots.length === 0) return abs;
  const real = await realpathLoose(abs);
  for (const r of roots) {
    if (isInside(await realpathLoose(absPath(r)), real)) return abs;
  }
  throw new Error(`Path is outside the allowed roots: ${p}`);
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
  return { text: decodeUtf8(buf.subarray(0, max)), truncated: true };
}
