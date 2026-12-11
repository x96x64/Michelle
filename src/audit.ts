import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { localIso } from "./util.js";

const SECRET_KEY = /(pass(word|phrase)?|token|secret|api[_-]?key|authorization|credential|private[_-]?key)/i;
const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+\/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{6,}/g,
  /\b(?:ghp|gho|ghs|github_pat|xox[baprs])[_-][A-Za-z0-9_-]{8,}/g,
];
const REDACTED = "[REDACTED]";
const MAX_STRING = 200;
/** Tools whose content arguments are logged as length and hash only. */
const CONTENT_KEYS: Record<string, string[]> = {
  write_file: ["content"],
  upload_file: ["content_base64"],
  send_input: ["text"],
  set_clipboard: [],
};

/** Tools whose object arguments are logged as key names only, because the values may be secrets. */
const KEY_ONLY_ARGS: Record<string, string[]> = {
  start_job: ["env"],
};

function maskString(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
  return out.length > MAX_STRING ? out.slice(0, MAX_STRING) + `…(${out.length} chars)` : out;
}

function maskValue(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return maskString(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > 4) return "[nested]";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => maskValue(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : maskValue(val, depth + 1);
  }
  return out;
}

export function sanitizeArgs(tool: string, args: unknown): unknown {
  if (!args || typeof args !== "object") return args ?? {};
  const copy: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const key of CONTENT_KEYS[tool] ?? []) {
    if (typeof copy[key] === "string") {
      const s = copy[key] as string;
      copy[key] = { length: s.length, sha256: crypto.createHash("sha256").update(s).digest("hex") };
    }
  }
  for (const key of KEY_ONLY_ARGS[tool] ?? []) {
    const v = copy[key];
    if (v && typeof v === "object" && !Array.isArray(v)) copy[key] = { keys: Object.keys(v).slice(0, 50) };
  }
  return maskValue(copy);
}

export interface AuditEntry {
  client: string;
  tool: string;
  args: unknown;
  result: "ok" | "error";
  durationMs: number;
  error?: string;
}

export interface AuditOptions {
  maxBytes?: number;
  generations?: number;
}

export class AuditLog {
  private maxBytes: number;
  private generations: number;
  constructor(private file: string, opts: AuditOptions = {}) {
    this.maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
    this.generations = opts.generations ?? 5;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }

  write(e: AuditEntry): void {
    const line =
      JSON.stringify({
        time: localIso(),
        client: maskString(e.client),
        tool: e.tool,
        args: sanitizeArgs(e.tool, e.args),
        result: e.result,
        durationMs: e.durationMs,
        ...(e.error ? { error: maskString(e.error) } : {}),
      }) + "\n";
    this.rotateIfNeeded(Buffer.byteLength(line));
    fs.appendFileSync(this.file, line, { mode: 0o600 });
  }

  private rotateIfNeeded(incoming: number): void {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size + incoming <= this.maxBytes) return;
    const last = `${this.file}.${this.generations}`;
    fs.rmSync(last, { force: true });
    for (let i = this.generations - 1; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    fs.renameSync(this.file, `${this.file}.1`);
  }
}
