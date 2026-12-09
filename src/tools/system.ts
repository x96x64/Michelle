import fs from "node:fs/promises";
import os from "node:os";
import { z } from "zod";
import type { AppCtx } from "../context.js";
import { launchdStatus, RC_LABEL, SERVER_LABEL, runTailscale } from "../platform.js";
import { fail, json, text } from "./helpers.js";
import type { ToolDef } from "./registry.js";

export interface SleepInfo {
  preventIdleSleep: boolean;
  preventSystemSleep: boolean;
  sleepDisabled: boolean;
  amphetamineAssertion: boolean;
  anyActive: boolean;
}

/** Parses `pmset -g assertions` and `pmset -g` output. */
export function parseSleepInfo(assertions: string, settings: string): SleepInfo {
  const flag = (name: string) => new RegExp(`^\\s*${name}\\s+1\\s*$`, "m").test(assertions);
  const preventIdleSleep = flag("PreventUserIdleSystemSleep");
  const preventSystemSleep = flag("PreventSystemSleep");
  const sleepDisabled = /^\s*SleepDisabled\s+1\s*$/m.test(settings);
  const amphetamineAssertion = /Amphetamine/i.test(assertions.split("\n").filter((l) => /^\s*pid \d+/.test(l)).join("\n"));
  return {
    preventIdleSleep,
    preventSystemSleep,
    sleepDisabled,
    amphetamineAssertion,
    anyActive: preventIdleSleep || preventSystemSleep || sleepDisabled || amphetamineAssertion,
  };
}

export function parseBattery(out: string): { source?: string; percent?: number; state?: string } {
  const source = out.match(/Now drawing from '([^']+)'/)?.[1];
  const m = out.match(/(\d+)%;\s*([^;]+);/);
  return { source, percent: m ? Number(m[1]) : undefined, state: m?.[2]?.trim() };
}

export function systemTools(ctx: AppCtx): ToolDef[] {
  const exec = ctx.deps.exec;
  const ann = (ro: boolean, d: boolean, i: boolean) => ({ readOnlyHint: ro, destructiveHint: d, idempotentHint: i, openWorldHint: false });

  return [
    {
      name: "system_status",
      title: "System status",
      description:
        "Battery and power, sleep prevention (pmset assertions and SleepDisabled), Amphetamine, network, Tailscale and Funnel, launchd agents and disk. warnings lists problems such as a Mac that may go to sleep.",
      inputSchema: {},
      annotations: ann(true, false, true),
      async handler() {
        const warnings: string[] = [];
        const [batt, assertions, settings, amph, ts, funnel, rc, srv] = await Promise.all([
          exec("/usr/bin/pmset", ["-g", "batt"]),
          exec("/usr/bin/pmset", ["-g", "assertions"]),
          exec("/usr/bin/pmset", ["-g"]),
          exec("/usr/bin/pgrep", ["-x", "Amphetamine"]),
          runTailscale(exec, ["status", "--json"], ctx.deps.tailscaleExists),
          runTailscale(exec, ["funnel", "status"], ctx.deps.tailscaleExists),
          launchdStatus(exec, RC_LABEL),
          launchdStatus(exec, SERVER_LABEL),
        ]);
        const sleep = parseSleepInfo(assertions.stdout, settings.stdout);
        const amphetamineRunning = amph.code === 0 && amph.stdout.trim().length > 0;
        if (!sleep.anyActive) {
          warnings.push(
            "No sleep-prevention assertion is active and SleepDisabled is 0. The Mac may sleep and become unreachable. Start an Amphetamine session or run `caffeinate -s`.",
          );
        }
        let tailscale: Record<string, unknown> = { available: false };
        if (ts.code === 0) {
          try {
            const j = JSON.parse(ts.stdout);
            tailscale = { available: true, backendState: j.BackendState, dnsName: j.Self?.DNSName, online: j.Self?.Online };
            if (j.BackendState && j.BackendState !== "Running") warnings.push(`Tailscale is not running (state: ${j.BackendState})`);
          } catch {
            tailscale = { available: true, raw: ts.stdout.slice(0, 500) };
          }
        }
        const net: Record<string, string[]> = {};
        for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
          const v = (addrs ?? []).filter((a) => !a.internal).map((a) => a.address);
          if (v.length) net[name] = v;
        }
        let disk: Record<string, number> | undefined;
        try {
          const s = await fs.statfs("/");
          disk = { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
        } catch {
          /* ignore */
        }
        return json({
          time: new Date().toISOString(),
          hostname: os.hostname(),
          uptimeSeconds: Math.round(os.uptime()),
          battery: parseBattery(batt.stdout),
          sleepPrevention: sleep,
          amphetamineRunning,
          network: net,
          tailscale,
          funnel: funnel.code === 0 ? funnel.stdout.trim().slice(0, 1000) : null,
          launchd: { remoteControl: rc, server: srv },
          disk,
          warnings,
        });
      },
    },
    {
      name: "list_processes",
      title: "List processes",
      description: "List processes (pid, ppid, user, cpu, mem, command). Optionally filter by a substring of the command.",
      inputSchema: { filter: z.string().optional(), limit: z.number().int().min(1).max(1000).optional() },
      annotations: ann(true, false, true),
      async handler(a: { filter?: string; limit?: number }) {
        const r = await exec("/bin/ps", ["-axo", "pid=,ppid=,user=,%cpu=,%mem=,etime=,command="], { timeoutMs: 15_000 });
        if (r.code !== 0) return fail(`ps failed: ${r.stderr.trim()}`);
        const rows = r.stdout
          .split("\n")
          .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(.*)$/))
          .filter((m): m is RegExpMatchArray => !!m)
          .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), user: m[3], cpu: Number(m[4]), mem: Number(m[5]), elapsed: m[6], command: m[7].slice(0, 300) }))
          .filter((p) => !a.filter || p.command.toLowerCase().includes(a.filter.toLowerCase()));
        const limit = a.limit ?? 200;
        return json({ count: Math.min(rows.length, limit), total: rows.length, processes: rows.slice(0, limit) });
      },
    },
    {
      name: "kill_process",
      title: "Kill process",
      description: "Send a signal (default SIGTERM) to a process by pid.",
      inputSchema: { pid: z.number().int().min(2), signal: z.enum(["SIGTERM", "SIGINT", "SIGHUP", "SIGKILL", "SIGSTOP", "SIGCONT"]).optional() },
      annotations: ann(false, true, false),
      async handler(a: { pid: number; signal?: NodeJS.Signals }) {
        if (a.pid === process.pid) return fail("Refusing to signal the Michelle server itself");
        try {
          ctx.deps.kill(a.pid, a.signal ?? "SIGTERM");
        } catch (e: any) {
          return fail(`kill failed: ${e.message}`);
        }
        return text(`Sent ${a.signal ?? "SIGTERM"} to ${a.pid}`);
      },
    },
  ];
}
