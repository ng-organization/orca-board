import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCliIfMain } from "./check-shared.ts";
import {
  assertDisjointGhSubcommands,
  generateGhRulesTableSource,
  resolveRealBinOrThrow,
  runRealHelpText,
} from "./outbound-tables/outbound-gh-tables.ts";
import {
  ALLOWED_GIT_SUBCOMMANDS,
  DIFF_CAPABLE_CMDS,
  DISALLOWED_GIT_LONG_BY_CMD,
  DISALLOWED_GIT_SHORT_BY_CMD,
  EXTRA_GH_NO_TEXT_WRITE_FLAGS,
  EXTRA_GH_READ_FLAGS,
  EXTRA_SUBCMD_FLAGS,
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_READ_SUBCOMMANDS,
  GLOBAL_DISALLOWED_GIT_LONG,
  REV_WALK_CMDS,
  SHARED_REV_BOOL_LONG,
  SHARED_REV_BOOL_SHORT,
  SHARED_REV_VAL_LONG,
  SHARED_REV_VAL_SHORT,
} from "./outbound-tables/outbound-tables-config.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const GIT_TABLE_PATH = resolve(REPO_ROOT, "packages/outbound-args/src/git/generated-options.ts");
const GH_READ_TABLE_PATH = resolve(REPO_ROOT, "packages/outbound-args/src/gh/rules/generated-read-rules.ts");
const GH_NO_TEXT_WRITE_TABLE_PATH = resolve(
  REPO_ROOT,
  "packages/outbound-args/src/gh/rules/generated-no-text-write-rules.ts",
);

interface ExtractedCmdOpts {
  readonly boolLong: Set<string>;
  readonly valLong: Set<string>;
  readonly boolShort: Set<string>;
  readonly valShort: Set<string>;
}

function addAll(target: Set<string>, items: Iterable<string>): void {
  for (const item of items) target.add(item);
}

function parseCompletionHelperTokens(text: string, opts: ExtractedCmdOpts): void {
  for (const raw of text.split(/\s+/u)) {
    const tok = raw.trim();
    if (!tok.startsWith("--") || tok === "--" || tok === "--git-completion-helper") continue;
    if (tok.endsWith("=")) opts.valLong.add(tok.slice(0, -1));
    else opts.boolLong.add(tok);
  }
}

function addLongWithNoVariant(rawLong: string, takesVal: boolean, optionalVal: boolean, opts: ExtractedCmdOpts): void {
  const names = rawLong.startsWith("--[no-]")
    ? [`--${rawLong.slice(7)}`, `--no-${rawLong.slice(7)}`]
    : [rawLong];
  for (const name of names) {
    if (name.startsWith("--no-") || !takesVal) {
      opts.boolLong.add(name);
    } else {
      opts.valLong.add(name);
      if (optionalVal) opts.boolLong.add(name);
    }
  }
}

function recordShortOpt(ch: string, takesVal: boolean, optionalVal: boolean, opts: ExtractedCmdOpts): void {
  if (!takesVal) {
    opts.boolShort.add(ch);
    return;
  }
  opts.valShort.add(ch);
  if (optionalVal) opts.boolShort.add(ch);
}

function parseGitOptionLine(line: string, opts: ExtractedCmdOpts): void {
  const m = /^\s{1,8}(?:-([A-Za-z0-9]),\s*)?(--(?:\[no-\])?[a-z0-9][a-z0-9-]*)(?:(\[?=[^\s]+)|(?:\s+(<[^>]+>)))?/u.exec(line);
  if (m !== null && m[2] !== undefined) {
    const takesVal = m[3] !== undefined || m[4] !== undefined;
    const optionalVal = m[3]?.startsWith("[") === true;
    addLongWithNoVariant(m[2], takesVal, optionalVal, opts);
    if (m[1] !== undefined) recordShortOpt(m[1], takesVal, optionalVal, opts);
    return;
  }
  const s = /^\s{1,8}-([A-Za-z0-9])(?:(\[?=<[^>]+>\]?)|(?:\s*(<[^>]+>)))?(?:\s|$)/u.exec(line);
  if (s?.[1] !== undefined) {
    recordShortOpt(s[1], s[2] !== undefined || s[3] !== undefined, s[2]?.startsWith("[") === true, opts);
  }
}

function parseGitUsageLine(line: string, opts: ExtractedCmdOpts): void {
  if (!/^\s*(?:usage:|or:|\s{10,}\[)/u.test(line)) return;
  for (const lm of line.matchAll(/(--(?:\[no-\])?[a-z0-9][a-z0-9-]*)(?:(\[?=<[^>]+>\]?)|(?:\s+(<[^>]+>)))?/gu)) {
    if (lm[1] === undefined) continue;
    addLongWithNoVariant(lm[1], lm[2] !== undefined || lm[3] !== undefined, lm[2]?.startsWith("[") === true, opts);
  }
  for (const sm of line.matchAll(/(?<![A-Za-z0-9-])-(?:([A-Za-z0-9]))(?:(<[^>]+>)|(?:\s+(<[^>]+>)))?(?![A-Za-z0-9-])/gu)) {
    if (sm[1] === undefined) continue;
    recordShortOpt(sm[1], sm[2] !== undefined || sm[3] !== undefined, false, opts);
  }
}

function parseGitHelpText(text: string, opts: ExtractedCmdOpts): void {
  for (const line of text.split("\n")) {
    parseGitOptionLine(line, opts);
    parseGitUsageLine(line, opts);
  }
}

function buildSingleGitCmdTuple(gitBin: string, cmd: string, diffShared: ExtractedCmdOpts): readonly string[] {
  const opts: ExtractedCmdOpts = {
    boolLong: new Set(["--help"]), valLong: new Set(), boolShort: new Set(["h"]), valShort: new Set(),
  };
  parseCompletionHelperTokens(runRealHelpText(gitBin, [cmd, "--git-completion-helper"], false), opts);
  parseGitHelpText(runRealHelpText(gitBin, [cmd, "-h"], false), opts);

  if (DIFF_CAPABLE_CMDS.has(cmd)) {
    addAll(opts.boolLong, diffShared.boolLong);
    addAll(opts.valLong, diffShared.valLong);
    addAll(opts.boolShort, diffShared.boolShort);
    addAll(opts.valShort, diffShared.valShort);
  }
  if (REV_WALK_CMDS.has(cmd)) {
    addAll(opts.boolLong, SHARED_REV_BOOL_LONG);
    addAll(opts.valLong, SHARED_REV_VAL_LONG);
    addAll(opts.boolShort, SHARED_REV_BOOL_SHORT);
    addAll(opts.valShort, SHARED_REV_VAL_SHORT);
  }
  const extra = EXTRA_SUBCMD_FLAGS[cmd];
  if (extra !== undefined) {
    addAll(opts.boolLong, extra.bl ?? []);
    addAll(opts.valLong, extra.vl ?? []);
    addAll(opts.boolShort, extra.bs ?? []);
    addAll(opts.valShort, extra.vs ?? []);
  }
  const deniedLong = new Set<string>(DISALLOWED_GIT_LONG_BY_CMD[cmd] ?? []);
  for (const d of GLOBAL_DISALLOWED_GIT_LONG) {
    if (opts.boolLong.has(d) || opts.valLong.has(d)) deniedLong.add(d);
  }
  for (const d of deniedLong) { opts.boolLong.delete(d); opts.valLong.delete(d); }
  const deniedShort = new Set(DISALLOWED_GIT_SHORT_BY_CMD[cmd] ?? []);
  for (const d of deniedShort) { opts.boolShort.delete(d); opts.valShort.delete(d); }

  return [
    [...opts.boolLong].sort().join(" "),
    [...opts.valLong].sort().join(" "),
    [...opts.boolShort].sort().join(""),
    [...opts.valShort].sort().join(""),
    [...deniedLong].sort().join(" "),
    [...deniedShort].sort().join(""),
  ];
}

function generateGitOptionsSource(gitBin: string): string {
  const diffShared: ExtractedCmdOpts = {
    boolLong: new Set(), valLong: new Set(), boolShort: new Set(), valShort: new Set(),
  };
  parseCompletionHelperTokens(runRealHelpText(gitBin, ["diff", "--git-completion-helper"], false), diffShared);
  parseGitHelpText(runRealHelpText(gitBin, ["diff", "-h"], false), diffShared);

  const lines: string[] = [
    "// GENERATED BY tools/check-outbound-tables.ts --write — DO NOT EDIT BY HAND.",
    "// Compact tuple per allowed git subcommand: [boolLong, valLong, boolShort, valShort, deniedLong, deniedShort]",
    "export type CompactGitOptionTuple = readonly [string, string, string, string, string, string];",
    "",
    "export const GENERATED_GIT_SUBCOMMAND_OPTIONS: Readonly<Record<string, CompactGitOptionTuple>> = {",
  ];
  for (const cmd of [...ALLOWED_GIT_SUBCOMMANDS].sort()) {
    lines.push(`  ${JSON.stringify(cmd)}: ${JSON.stringify(buildSingleGitCmdTuple(gitBin, cmd, diffShared))},`);
  }
  lines.push("};", "");
  return lines.join("\n");
}

async function main(): Promise<void> {
  assertDisjointGhSubcommands();
  const [gitBin, ghBin] = await Promise.all([
    resolveRealBinOrThrow("git", process.env),
    resolveRealBinOrThrow("gh", process.env),
  ]);
  const writeMode = process.argv.includes("--write");
  const gitSrc = generateGitOptionsSource(gitBin);
  const ghReadSrc = generateGhRulesTableSource({
    ghBin,
    subcommands: GH_READ_SUBCOMMANDS,
    extraFlagsMap: EXTRA_GH_READ_FLAGS,
    headerLines: [
      "// Compact tuple per safe gh read subcommand: [boolLong, valLong, boolShort, valShort, repoPosMode]",
      "// repoPosMode: 0 = no positional repo, 1 = positional repo slug at index 0, 2 = positional resource URL overrides GH_REPO",
      "export type CompactGhReadRuleTuple = readonly [string, string, string, string, 0 | 1 | 2];",
    ],
    exportName: "GENERATED_GH_READ_RULES",
  });
  const ghNoTextWriteSrc = generateGhRulesTableSource({
    ghBin,
    subcommands: GH_NO_TEXT_WRITE_SUBCOMMANDS,
    extraFlagsMap: EXTRA_GH_NO_TEXT_WRITE_FLAGS,
    headerLines: [
      "// Compact tuple per no-text-write gh subcommand: [boolLong, valLong, boolShort, valShort, repoPosMode]",
      'import type { CompactGhReadRuleTuple } from "./generated-read-rules.ts";',
    ],
    exportName: "GENERATED_GH_NO_TEXT_WRITE_RULES",
  });
  if (!writeMode) {
    const upToDate =
      readFileSync(GIT_TABLE_PATH, "utf8") === gitSrc &&
      readFileSync(GH_READ_TABLE_PATH, "utf8") === ghReadSrc &&
      readFileSync(GH_NO_TEXT_WRITE_TABLE_PATH, "utf8") === ghNoTextWriteSrc;
    if (!upToDate) {
      process.stderr.write("generated outbound tables are out of date; run: node tools/quality/check-outbound-tables.ts --write\n");
      process.exitCode = 1;
    }
    return;
  }
  writeFileSync(GIT_TABLE_PATH, gitSrc, "utf8");
  writeFileSync(GH_READ_TABLE_PATH, ghReadSrc, "utf8");
  writeFileSync(GH_NO_TEXT_WRITE_TABLE_PATH, ghNoTextWriteSrc, "utf8");
}

runCliIfMain(import.meta.url, "外发命令规则表核对", main);
