import { z } from "zod";
import type { AppCtx } from "../context.js";
import { allowedPath, decodeUtf8, fail, json, text, truncate } from "./helpers.js";
import { describeJob, spawnShell } from "./jobs.js";
import type { ToolDef } from "./registry.js";
import { resolveClaude } from "../platform.js";

// Used when claude_run gets no permission_mode: the job runs unattended, so a mode that asks would only deny tools.
const CLAUDE_DEFAULT_PERMISSION_MODE = "auto";
const CLAUDE_PERMISSION_MODES = ["manual", "acceptEdits", "plan", "dontAsk", "auto"] as const;

export function shellTools(ctx: AppCtx): ToolDef[] {
  const { limits } = ctx.config;
  const ann = (ro: boolean, d: boolean, i: boolean, ow: boolean) => ({ readOnlyHint: ro, destructiveHint: d, idempotentHint: i, openWorldHint: ow });

  return [
    {
      name: "run_command",
      title: "Run command",
      description: "Run a shell command synchronously with the configured login shell (default /bin/zsh -lc). Default timeout 60 s, maximum 600 s. Output is capped at 256 KiB.",
      inputSchema: { command: z.string().min(1), cwd: z.string().optional(), timeout: z.number().int().min(1).optional() },
      annotations: ann(false, true, false, true),
      async handler(a: { command: string; cwd?: string; timeout?: number }) {
        const timeout = Math.min(a.timeout ?? limits.commandDefaultTimeoutSec, limits.commandMaxTimeoutSec);
        const cwd = a.cwd ? await allowedPath(ctx.config, a.cwd) : undefined;
        const child = spawnShell(ctx.config.shell, a.command, cwd);
        const cap = limits.outputBytes;
        let truncated = false;
        const collect = () => {
          const chunks: Buffer[] = [];
          let size = 0;
          return {
            add(d: Buffer) {
              const room = cap - size;
              if (room > 0) chunks.push(d.length > room ? d.subarray(0, room) : d);
              if (d.length > room) truncated = true;
              size += Math.max(0, Math.min(d.length, room));
            },
            text: () => decodeUtf8(Buffer.concat(chunks)),
          };
        };
        const out = collect();
        const err = collect();
        child.stdout?.on("data", (d: Buffer) => out.add(d));
        child.stderr?.on("data", (d: Buffer) => err.add(d));
        child.stdin?.end();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }, timeout * 1000);
        const result = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolve) => {
          child.on("error", (e) => resolve({ code: null, signal: null, error: e.message }));
          child.on("close", (code, signal) => resolve({ code, signal }));
        });
        clearTimeout(timer);
        const o = truncate(out.text(), cap);
        const e = truncate(err.text(), cap);
        const payload = {
          exit_code: result.code,
          signal: result.signal,
          timed_out: timedOut,
          stdout: o.text,
          stderr: e.text,
          truncated: truncated || o.truncated || e.truncated,
          ...(result.error ? { error: result.error } : {}),
        };
        const r = json(payload);
        if (result.error || timedOut || result.code !== 0) r.isError = true;
        return r;
      },
    },
    {
      name: "start_job",
      title: "Start background job",
      description:
        "Start a shell command in the background and return a job_id. Optional env variables are merged over the server "
        + "environment, and timeout_sec (at most the configured maximum) terminates the job like stop_job. "
        + "With stdin=true the job keeps stdin open so that send_input can write to it; otherwise stdin is closed.",
      inputSchema: {
        command: z.string().min(1),
        cwd: z.string().optional(),
        env: z.record(z.string(), z.string()).optional().describe("Environment variables added to the server environment"),
        timeout_sec: z.number().int().min(1).optional().describe("Terminate the job after this many seconds"),
        stdin: z.boolean().optional().describe("Keep stdin open for send_input (default false)"),
      },
      annotations: ann(false, true, false, true),
      async handler(a: { command: string; cwd?: string; env?: Record<string, string>; timeout_sec?: number; stdin?: boolean }) {
        const cwd = a.cwd ? await allowedPath(ctx.config, a.cwd) : undefined;
        const timeoutSec = a.timeout_sec ? Math.min(a.timeout_sec, limits.commandMaxTimeoutSec) : undefined;
        const job = ctx.jobs.start({
          kind: "shell",
          label: a.command,
          cwd,
          keepStdin: a.stdin === true,
          timeoutSec,
          spawn: () => spawnShell(ctx.config.shell, a.command, cwd, a.env),
        });
        return json(describeJob(job));
      },
    },
    {
      name: "send_input",
      title: "Send input to job",
      description:
        "Write text to the stdin of a running background job that was started with stdin=true. Pass close_stdin=true to send end of file after the text. "
        + "Fails when the job is not running or its stdin is already closed.",
      inputSchema: { job_id: z.string(), text: z.string(), close_stdin: z.boolean().optional() },
      annotations: ann(false, true, false, true),
      async handler(a: { job_id: string; text: string; close_stdin?: boolean }) {
        const err = ctx.jobs.sendInput(a.job_id, a.text, a.close_stdin ?? false);
        if (err) return fail(err);
        return text(`Sent ${a.text.length} characters${a.close_stdin ? " and closed stdin" : ""}`);
      },
    },
    {
      name: "get_job_output",
      title: "Get job output",
      description: "Get status and output of a job. Pass offset (from next_offset) to read only new output.",
      inputSchema: { job_id: z.string(), offset: z.number().int().min(0).optional() },
      annotations: ann(true, false, true, false),
      async handler(a: { job_id: string; offset?: number }) {
        const job = ctx.jobs.get(a.job_id);
        if (!job) return fail("Unknown job_id");
        const o = ctx.jobs.output(job, a.offset ?? 0, limits.outputBytes);
        return json({ ...describeJob(job), output: o.text, next_offset: o.nextOffset, output_truncated_at_start: o.truncatedStart });
      },
    },
    {
      name: "stop_job",
      title: "Stop job",
      description: "Send SIGTERM (or SIGKILL with force=true) to a running job.",
      inputSchema: { job_id: z.string(), force: z.boolean().optional() },
      annotations: ann(false, true, false, false),
      async handler(a: { job_id: string; force?: boolean }) {
        const job = ctx.jobs.get(a.job_id);
        if (!job) return fail("Unknown job_id");
        if (!ctx.jobs.stop(a.job_id, a.force ? "SIGKILL" : "SIGTERM")) return fail(`Job is not running (status: ${job.status})`);
        return text("Stop signal sent");
      },
    },
    {
      name: "list_jobs",
      title: "List jobs",
      description: "List background jobs, including claude_run jobs.",
      inputSchema: {},
      annotations: ann(true, false, true, false),
      async handler() {
        return json(ctx.jobs.list().map(describeJob));
      },
    },
    {
      name: "claude_run",
      title: "Run Claude Code",
      description:
        "Run `claude -p` with the given prompt in a working directory as a background job. Returns a job_id; fetch the result with claude_job_result. "
        + "The job runs unattended, so permission_mode defaults to auto and no tool waits for an approval nobody can give.",
      inputSchema: {
        prompt: z.string().min(1),
        cwd: z.string(),
        model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
        permission_mode: z
          .enum(CLAUDE_PERMISSION_MODES)
          .optional()
          .describe("Claude Code permission mode. Defaults to auto because the job runs unattended."),
        max_turns: z.number().int().min(1).max(200).optional(),
      },
      annotations: ann(false, false, false, true),
      async handler(a: { prompt: string; cwd: string; model?: string; permission_mode?: string; max_turns?: number }) {
        const cwd = await allowedPath(ctx.config, a.cwd);
        const claude = ctx.deps.resolveClaude();
        if (!claude) return fail("claude executable not found on PATH or in ~/.nvm/versions/node/*/bin");
        const args = ["-p", "--output-format", "text"];
        if (a.model) args.push("--model", a.model);
        args.push("--permission-mode", a.permission_mode ?? CLAUDE_DEFAULT_PERMISSION_MODE);
        if (a.max_turns) args.push("--max-turns", String(a.max_turns));
        // The prompt goes through stdin so it can never be parsed as an option.
        const job = ctx.jobs.start({
          kind: "claude",
          label: a.prompt,
          cwd,
          input: a.prompt,
          spawn: () => ctx.deps.spawnClaude(claude, args, { cwd }),
        });
        return json(describeJob(job));
      },
    },
    {
      name: "claude_job_result",
      title: "Get Claude Code result",
      description: "Get status and output of a claude_run job.",
      inputSchema: { job_id: z.string(), offset: z.number().int().min(0).optional() },
      annotations: ann(true, false, true, false),
      async handler(a: { job_id: string; offset?: number }) {
        const job = ctx.jobs.get(a.job_id);
        if (!job || job.kind !== "claude") return fail("Unknown claude job_id");
        const o = ctx.jobs.output(job, a.offset ?? 0, limits.outputBytes);
        return json({ ...describeJob(job), output: o.text, next_offset: o.nextOffset });
      },
    },
  ];
}

export { resolveClaude };
