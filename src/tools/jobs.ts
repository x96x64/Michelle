import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const MAX_BUFFER_CHARS = 1024 * 1024;
const MAX_JOBS = 100;

export type JobStatus = "running" | "exited" | "killed" | "failed";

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
}

export interface StartOptions {
  kind: "shell" | "claude";
  label: string;
  cwd?: string;
  /** Factory so callers can inject the spawner. */
  spawn: () => ChildProcess;
  input?: string;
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
    });
    child.on("close", (code, signal) => {
      job.exitCode = code;
      job.signal = signal;
      job.endedAt = Date.now();
      if (job.status === "running") job.status = job.stopRequested || signal ? "killed" : "exited";
    });
    if (child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(o.input ?? "");
    }
    return job;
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

export function spawnShell(shell: string[], command: string, cwd?: string): ChildProcess {
  const [file, ...args] = shell;
  return spawn(file, [...args, command], { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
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
    output_chars: j.total,
  };
}
