#!/usr/bin/env node
// Prints the GitHub Release notes of a version, taken from CHANGELOG.md.
// Usage: node scripts/release-notes.mjs VERSION   (VERSION may start with "v")
// The output is the body of the section "## [VERSION]" without its heading, a blank line, and the line
// "**Full Changelog**: <URL>", where URL is the link reference of that version. When installer/release-notes.md exists,
// its text, with <version> replaced, goes between the section and that line. Exits with status 1 and a message
// on standard error when the section or its link is missing or the section is empty.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function releaseNotes(text, rawVersion, extra = "") {
  const version = rawVersion.replace(/^v/, "");
  const lines = text.split("\n");
  const heading = new RegExp(`^## \\[${escape(version)}\\]`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## [") || /^\[[^\]]+\]: /.test(line)) break;
    body.push(line);
  }
  const section = body.join("\n").replace(/^\n+|\n+$/g, "");
  if (section.trim() === "") throw new Error(`The CHANGELOG.md section for ${version} is empty`);
  const link = text.match(new RegExp(`^\\[${escape(version)}\\]: (\\S+)\\s*$`, "m"));
  if (!link) throw new Error(`CHANGELOG.md has no link reference for ${version}`);
  const note = extra.trim() === "" ? "" : `\n\n${extra.trim().replaceAll("<version>", version)}`;
  return `${section}${note}\n\n**Full Changelog**: ${link[1]}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error("usage: release-notes.mjs VERSION");
    process.exit(2);
  }
  try {
    const changelog = fileURLToPath(new URL("../CHANGELOG.md", import.meta.url));
    const extraPath = fileURLToPath(new URL("../installer/release-notes.md", import.meta.url));
    const extra = existsSync(extraPath) ? readFileSync(extraPath, "utf8") : "";
    process.stdout.write(releaseNotes(readFileSync(changelog, "utf8"), process.argv[2], extra));
  } catch (error) {
    console.error(`release-notes.mjs: ${error.message}`);
    process.exit(1);
  }
}
