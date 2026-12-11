import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppCtx } from "../context.js";
import { allowedPath, fail, json, text, truncate, type ToolResult } from "./helpers.js";
import type { ToolDef } from "./registry.js";

const MAX_READ_FILE = 64 * 1024 * 1024;

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export function fileTools(ctx: AppCtx): ToolDef[] {
  const { limits } = ctx.config;
  const guard = (p: string) => allowedPath(ctx.config, p);
  const ann = (ro: boolean, d: boolean, i: boolean) => ({ readOnlyHint: ro, destructiveHint: d, idempotentHint: i, openWorldHint: false });

  return [
    {
      name: "read_file",
      title: "Read file",
      description: "Read a UTF-8 text file. Optional 1-based start line and line count. Output is capped.",
      inputSchema: {
        path: z.string().describe("Absolute path (~ allowed)"),
        start_line: z.number().int().min(1).optional(),
        line_count: z.number().int().min(1).optional(),
      },
      annotations: ann(true, false, true),
      async handler(a: { path: string; start_line?: number; line_count?: number }): Promise<ToolResult> {
        const p = await guard(a.path);
        const st = await fs.stat(p);
        if (!st.isFile()) return fail("Not a regular file");
        if (st.size > MAX_READ_FILE) return fail("File is too large to read");
        let content = await fs.readFile(p, "utf8");
        if (a.start_line || a.line_count) {
          const lines = content.split("\n");
          const s = (a.start_line ?? 1) - 1;
          content = lines.slice(s, a.line_count ? s + a.line_count : undefined).join("\n");
        }
        const t = truncate(content, limits.outputBytes);
        return text(t.truncated ? `${t.text}\n[truncated at ${limits.outputBytes} bytes; use start_line/line_count]` : t.text);
      },
    },
    {
      name: "stat_path",
      title: "Stat path",
      description:
        "Return the type (file, directory, symlink or other), size, octal mode and timestamps of a path. "
        + "Symbolic links are described as links, with their target, unless follow_symlinks=true.",
      inputSchema: {
        path: z.string().describe("Absolute path (~ allowed)"),
        follow_symlinks: z.boolean().optional().describe("Describe the link target instead of the link (default false)"),
      },
      annotations: ann(true, false, true),
      async handler(a: { path: string; follow_symlinks?: boolean }): Promise<ToolResult> {
        const p = await guard(a.path);
        const st = a.follow_symlinks ? await fs.stat(p) : await fs.lstat(p);
        const type = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
        return json({
          path: p,
          type,
          size: st.size,
          mode: (st.mode & 0o7777).toString(8).padStart(4, "0"),
          mtime: st.mtime.toISOString(),
          ctime: st.ctime.toISOString(),
          birthtime: st.birthtime.toISOString(),
          ...(type === "symlink" ? { link_target: await fs.readlink(p) } : {}),
        });
      },
    },
    {
      name: "write_file",
      title: "Write file",
      description: "Write a text file. Overwriting an existing file requires overwrite=true. Parent directories are created.",
      inputSchema: { path: z.string(), content: z.string(), overwrite: z.boolean().optional() },
      annotations: ann(false, true, true),
      async handler(a: { path: string; content: string; overwrite?: boolean }) {
        const p = await guard(a.path);
        await fs.mkdir(path.dirname(p), { recursive: true });
        try {
          await fs.writeFile(p, a.content, { flag: a.overwrite ? "w" : "wx" });
        } catch (e: any) {
          if (e.code === "EEXIST") return fail("File exists; pass overwrite=true to replace it");
          throw e;
        }
        return text(`Wrote ${Buffer.byteLength(a.content)} bytes to ${p}`);
      },
    },
    {
      name: "edit_file",
      title: "Edit file",
      description: "Replace a string in a file. old_string must occur exactly once unless replace_all is true.",
      inputSchema: { path: z.string(), old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().optional() },
      annotations: ann(false, true, false),
      async handler(a: { path: string; old_string: string; new_string: string; replace_all?: boolean }) {
        const p = await guard(a.path);
        const content = await fs.readFile(p, "utf8");
        const count = content.split(a.old_string).length - 1;
        if (count === 0) return fail("old_string not found");
        if (count > 1 && !a.replace_all) return fail(`old_string occurs ${count} times; make it unique or set replace_all=true`);
        const updated = a.replace_all ? content.split(a.old_string).join(a.new_string) : content.replace(a.old_string, () => a.new_string);
        await fs.writeFile(p, updated);
        return text(`Replaced ${a.replace_all ? count : 1} occurrence(s) in ${p}`);
      },
    },
    {
      name: "list_directory",
      title: "List directory",
      description: "List a directory. depth defaults to 1; max_entries defaults to 500.",
      inputSchema: {
        path: z.string(),
        depth: z.number().int().min(1).max(10).optional(),
        max_entries: z.number().int().min(1).max(5000).optional(),
      },
      annotations: ann(true, false, true),
      async handler(a: { path: string; depth?: number; max_entries?: number }) {
        const root = await guard(a.path);
        const maxDepth = a.depth ?? 1;
        const max = a.max_entries ?? 500;
        const out: Array<{ path: string; type: string; size?: number }> = [];
        let truncated = false;
        const walk = async (dir: string, depth: number): Promise<void> => {
          const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((x, y) => x.name.localeCompare(y.name));
          for (const e of entries) {
            if (out.length >= max) {
              truncated = true;
              return;
            }
            const full = path.join(dir, e.name);
            const type = e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "dir" : e.isFile() ? "file" : "other";
            let size: number | undefined;
            if (type === "file") size = (await fs.lstat(full).catch(() => undefined))?.size;
            out.push({ path: path.relative(root, full), type, size });
            if (type === "dir" && depth < maxDepth) await walk(full, depth + 1).catch(() => undefined);
            if (truncated) return;
          }
        };
        await walk(root, 1);
        return json({ root, entries: out, truncated });
      },
    },
    {
      name: "move_path",
      title: "Move or rename",
      description: "Move or rename a file or directory. Refuses to replace an existing destination unless overwrite=true.",
      inputSchema: { source: z.string(), destination: z.string(), overwrite: z.boolean().optional() },
      annotations: ann(false, true, false),
      async handler(a: { source: string; destination: string; overwrite?: boolean }) {
        const s = await guard(a.source);
        const d = await guard(a.destination);
        if (!(await exists(s))) return fail("Source does not exist");
        const destExists = await exists(d);
        if (destExists && !a.overwrite) return fail("Destination exists; pass overwrite=true to replace it");
        if (destExists) {
          const real = async (p: string) => path.join(await fs.realpath(path.dirname(p)), path.basename(p));
          const rs = await real(s);
          const rd = await real(d);
          const inside = (outer: string, inner: string) => !path.relative(outer, inner).startsWith("..");
          if (inside(rs, rd) || inside(rd, rs)) {
            return fail("Refusing to overwrite: source and destination are the same or one contains the other");
          }
          await fs.rm(d, { recursive: true, force: true });
        }
        await fs.mkdir(path.dirname(d), { recursive: true });
        try {
          await fs.rename(s, d);
        } catch (e: any) {
          if (e.code !== "EXDEV") throw e;
          await fs.cp(s, d, { recursive: true, force: !!a.overwrite });
          await fs.rm(s, { recursive: true });
        }
        return text(`Moved ${s} to ${d}`);
      },
    },
    {
      name: "copy_path",
      title: "Copy",
      description: "Copy a file or directory recursively. Refuses to replace existing files unless overwrite=true.",
      inputSchema: { source: z.string(), destination: z.string(), overwrite: z.boolean().optional() },
      annotations: ann(false, false, false),
      async handler(a: { source: string; destination: string; overwrite?: boolean }) {
        const s = await guard(a.source);
        const d = await guard(a.destination);
        if (!(await exists(s))) return fail("Source does not exist");
        await fs.mkdir(path.dirname(d), { recursive: true });
        try {
          await fs.cp(s, d, { recursive: true, force: !!a.overwrite, errorOnExist: !a.overwrite });
        } catch (e: any) {
          if (e.code === "ERR_FS_CP_EEXIST") return fail("Destination exists; pass overwrite=true to replace it");
          throw e;
        }
        return text(`Copied ${s} to ${d}`);
      },
    },
    {
      name: "trash_path",
      title: "Move to Trash",
      description: "Move a file or directory to the Trash (never deletes permanently).",
      inputSchema: { path: z.string() },
      annotations: ann(false, true, false),
      async handler(a: { path: string }) {
        const p = await guard(a.path);
        if (!(await exists(p))) return fail("Path does not exist");
        const r = await ctx.deps.exec("/usr/bin/trash", [p], { timeoutMs: 30_000 });
        if (r.code !== 0) return fail(`trash failed: ${(r.stderr || r.stdout).trim()}`);
        return text(`Moved ${p} to the Trash`);
      },
    },
    {
      name: "download_file",
      title: "Download file",
      description: "Return a file as base64 (max 10 MiB).",
      inputSchema: { path: z.string() },
      annotations: ann(true, false, true),
      async handler(a: { path: string }) {
        const p = await guard(a.path);
        const st = await fs.stat(p);
        if (!st.isFile()) return fail("Not a regular file");
        if (st.size > limits.transferBytes) return fail(`File is larger than ${limits.transferBytes} bytes`);
        const data = await fs.readFile(p);
        return json({ path: p, size: data.length, base64: data.toString("base64") });
      },
    },
    {
      name: "upload_file",
      title: "Upload file",
      description: "Write a file from base64 content (max 10 MiB). Overwriting requires overwrite=true.",
      inputSchema: { path: z.string(), content_base64: z.string(), overwrite: z.boolean().optional() },
      annotations: ann(false, true, true),
      async handler(a: { path: string; content_base64: string; overwrite?: boolean }) {
        const p = await guard(a.path);
        if (a.content_base64.length > Math.ceil((limits.transferBytes * 4) / 3) + 8) return fail("Content is too large");
        const data = Buffer.from(a.content_base64, "base64");
        if (data.length > limits.transferBytes) return fail("Content is too large");
        await fs.mkdir(path.dirname(p), { recursive: true });
        try {
          await fs.writeFile(p, data, { flag: a.overwrite ? "w" : "wx" });
        } catch (e: any) {
          if (e.code === "EEXIST") return fail("File exists; pass overwrite=true to replace it");
          throw e;
        }
        return text(`Wrote ${data.length} bytes to ${p}`);
      },
    },
    {
      name: "search_files",
      title: "Search files",
      description:
        "Search file contents (query, regular expression) and/or file names (name_glob) under a directory. Uses rg when an rg executable is on PATH, otherwise grep and find.",
      inputSchema: {
        path: z.string(),
        query: z.string().optional(),
        name_glob: z.string().optional(),
        max_results: z.number().int().min(1).max(2000).optional(),
      },
      annotations: ann(true, false, true),
      async handler(a: { path: string; query?: string; name_glob?: string; max_results?: number }) {
        const root = await guard(a.path);
        const max = a.max_results ?? 200;
        if (!a.query && !a.name_glob) return fail("Provide query and/or name_glob");
        const rg = ctx.deps.findExecutable("rg");
        let r;
        let tool: string;
        if (a.query) {
          if (rg) {
            tool = "rg";
            const args = ["--line-number", "--no-heading", "--color", "never", "--max-columns", "300", "-e", a.query];
            if (a.name_glob) args.push("-g", a.name_glob);
            args.push("--", root);
            r = await ctx.deps.exec(rg, args, { timeoutMs: 60_000 });
          } else {
            tool = "grep";
            const args = ["-rnIE", "-e", a.query];
            if (a.name_glob) args.push(`--include=${a.name_glob}`);
            args.push("--", root);
            r = await ctx.deps.exec("/usr/bin/grep", args, { timeoutMs: 60_000 });
          }
        } else if (rg) {
          tool = "rg";
          r = await ctx.deps.exec(rg, ["--files", "-g", a.name_glob!, "--", root], { timeoutMs: 60_000 });
        } else {
          tool = "find";
          r = await ctx.deps.exec("/usr/bin/find", [root, "-name", a.name_glob!], { timeoutMs: 60_000 });
        }
        if (r.code !== 0 && r.code !== 1 && !r.stdout) return fail(`${tool} failed: ${r.stderr.trim().slice(0, 500)}`);
        const lines = r.stdout.split("\n").filter(Boolean);
        const shown = lines.slice(0, max);
        return json({ tool, count: shown.length, truncated: lines.length > max, results: shown });
      },
    },
  ];
}
