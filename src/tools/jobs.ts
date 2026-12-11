import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const MAX_BUFFER_CHARS = 1024 * 1024;
const MAX_JOBS = 100;

export type JobStatus = "running" | "exited" | "killed" | "failed" | "timed_out";

export interface Job {
  id: string;
  kind: "shell" | "claude";
  label: string;
  cwd?: string;
  startedAt: number;
  endedAt?: number;
  status: JobStatus;
  exitCode: number | null;
  signal: string | null;
  /** Total characters ever produced; `buf` holds the tail. */
  total: number;
  buf: string;
  child?: ChildProcess;
  stopRequested: boolean;
  /** Set when the job was terminated because its timeout expired. */
  timedOut: boolean;
  timeoutSec?: number;
  /** Whether the job was started with a writable stdin (stdin=true). */
  stdinEnabled: boolean;
  /** True once stdin has been closed, or when the job never had a writable stdin. */
  stdinClosed: boolean;
  timer?: NodeJS.Timeout;
}

export interface StartOptions {
  kind: "shell" | "claude";
  label: string;
  cwd?: string;
  /** Factory so callers can inject the spawner. */
  spawn: () => ChildProcess;
  input?: string;
  /** Leave stdin open after `input` so that send_input can write to it. */
  keepStdin?: boolean;
  /** Terminate the job like stop() after this many seconds. */
  timeoutSec?: number;
}

export class JobManager {
  private jobs = new Map<string, Job>();

  start(o: StartOptions): Job {
    const job: Job = {
      id: randomUUID(),
      kind: o.kind,
      label: o.label,
      cwd: o.cwd,
      startedAt: Date.now(),
      status: "running",
      exitCode: null,
      signal: null,
      total: 0,
      buf: "",
      stopRequested: false,
      timedOut: false,
      timeoutSec: o.timeoutSec,
      stdinEnabled: o.keepStdin === true,
      stdinClosed: false,
    };
    this.jobs.set(job.id, job);
    this.evict();
    const append = (d: Buffer | string) => {
      const s = d.toString();
      job.total += s.length;
      job.buf += s;
      if (job.buf.length > MAX_BUFFER_CHARS) job.buf = job.buf.slice(job.buf.length - MAX_BUFFER_CHARS);
    };
    let child: ChildProcess;
    try {
      child = o.spawn();
    } catch (e: any) {
      job.status = "failed";
      job.endedAt = Date.now();
      job.stdinClosed = true;
      append(`spawn failed: ${e.message}\n`);
      return job;
    }
    job.child = child;
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e) => {
      append(`process error: ${e.message}\n`);
      if (job.status === "running") {
        job.status = "failed";
        job.endedAt = Date.now();
      }
      if (job.timer) clearTimeout(job.timer);
    });
    child.on("close", (code, signal) => {
      job.exitCode = code;
      job.signal = signal;
      job.endedAt = Date.now();
      job.stdinClosed = true;
      if (job.timer) clearTimeout(job.timer);
      if (job.status === "running") {
        job.status = job.timedOut ? "timed_out" : job.stopRequested || signal ? "killed" : "exited";
      }
    });
    if (child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.on("close", () => void (job.stdinClosed = true));
      if (o.keepStdin) {
        if (o.input) child.stdin.write(o.input);
      } else {
        child.stdin.end(o.input ?? "");
        job.stdinClosed = true;
      }
    } else {
      job.stdinClosed = true;
    }
    if (o.timeoutSec) {
      job.timer = setTimeout(() => {
        if (job.status !== "running") return;
        job.timedOut = true;
        this.stop(job.id);
      }, o.timeoutSec * 1000);
      job.timer.unref();
    }
    return job;
  }

  /** Writes to the stdin of a running job. Returns an error message, or undefined on success. */
  sendInput(id: string, input: string, closeStdin: boolean): string | undefined {
    const job = this.jobs.get(id);
    if (!job) return "Unknown job_id";
    if (job.status !== "running") return `Job is not running (status: ${job.status})`;
    if (!job.stdinEnabled) return "Job was started without stdin=true, so it takes no input";
    const stdin = job.child?.stdin;
    if (!stdin || job.stdinClosed || stdin.destroyed || stdin.writableEnded) return "Job stdin is closed";
    if (closeStdin) {
      stdin.end(input);
      job.stdinClosed = true;
    } else if (input) {
      stdin.write(input);
    }
    return undefined;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  /** Returns output from `offset` (characters since start), at most `maxChars`. */
  output(job: Job, offset: number, maxChars: number): { text: string; nextOffset: number; truncatedStart: boolean } {
    const startOfBuf = job.total - job.buf.length;
    const from = Math.max(offset, startOfBuf);
    const text = job.buf.slice(from - startOfBuf, from - startOfBuf + maxChars);
    return { text, nextOffset: from + text.length, truncatedStart: offset < startOfBuf };
  }

  stop(id: string, signal: NodeJS.Signals = "SIGTERM"): boolean {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running" || !job.child?.pid) return false;
    job.stopRequested = true;
    try {
      process.kill(-job.child.pid, signal);
    } catch {
      try {
        job.child.kill(signal);
      } catch {
        /* already gone */
      }
    }
    return true;
  }

  stopAll(): void {
    for (const j of this.jobs.values()) if (j.status === "running") this.stop(j.id);
  }

  private evict(): void {
    if (this.jobs.size <= MAX_JOBS) return;
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= MAX_JOBS) break;
      if (j.status !== "running") this.jobs.delete(id);
    }
  }
}

export function spawnShell(shell: string[], command: string, cwd?: string, env?: Record<string, string>): ChildProcess {
  const [file, ...args] = shell;
  const base = { cwd, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"], detached: true };
  return spawn(file, [...args, command], env ? { ...base, env: { ...process.env, ...env } } : base);
}

export function describeJob(j: Job) {
  return {
    job_id: j.id,
    kind: j.kind,
    label: j.label.slice(0, 200),
    cwd: j.cwd,
    status: j.status,
    exit_code: j.exitCode,
    signal: j.signal,
    started_at: new Date(j.startedAt).toISOString(),
    ended_at: j.endedAt ? new Date(j.endedAt).toISOString() : null,
    timeout_sec: j.timeoutSec ?? null,
    stdin_open: j.status === "running" && !j.stdinClosed,
    output_chars: j.total,
  };
}
