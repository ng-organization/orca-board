import { expect, it } from "vitest";
import { resolveGitCommandSync } from "../index.ts";
import { mapWithConcurrency, parseRealGhFlags, resolveRealBin, runHelpAsync } from "./help-tables-test-fixture.ts";

async function listAllLocalGitSubcommands(gitBin: string): Promise<readonly string[]> {
  const cmds = new Set<string>();
  const [helpA, listCmds] = await Promise.all([
    runHelpAsync(gitBin, ["help", "-a"]),
    runHelpAsync(gitBin, ["--list-cmds=main,others,builtins"]),
  ]);
  for (const line of helpA.split("\n")) {
    const m = /^\s{2,4}([a-z0-9][a-z0-9-]*)\s+/u.exec(line);
    if (m?.[1] !== undefined) cmds.add(m[1]);
  }
  for (const line of listCmds.split("\n")) {
    const tok = line.trim();
    if (/^[a-z0-9][a-z0-9-]*$/u.test(tok)) cmds.add(tok);
  }
  return [...cmds].sort();
}

interface DiscoveredExecOption { readonly cmd: string; readonly longFlag?: string; readonly shortChar?: string; }

const EXEC_LONG_NAME_RE = /^--(?:upload-pack|receive-pack|exec|extcmd|open-files-in-pager|pager|tool|ext-diff|textconv)$/u;
const EXEC_METAVAR_RE = /<(?:cmd|command|exec|pager|program|receive-pack|upload-pack|git-upload-pack|shell|tool)>/iu;

function recordDiscoveredOption(found: DiscoveredExecOption[], seen: Set<string>, opt: DiscoveredExecOption): void {
  const key = `${opt.cmd}:${opt.longFlag ?? ""}:${opt.shortChar ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  found.push(opt);
}

function scanOptionLineForExec(cmd: string, line: string, found: DiscoveredExecOption[], seen: Set<string>): void {
  const longMatch = /^\s{1,8}(?:-([A-Za-z0-9]),\s*)?(--(?:\[no-\])?[a-z0-9][a-z0-9-]*)(.*)$/u.exec(line);
  if (longMatch?.[2] !== undefined) {
    const canonicalLong = longMatch[2].startsWith("--[no-]") ? `--${longMatch[2].slice(7)}` : longMatch[2];
    const isTemplate = canonicalLong === "--template" && (cmd === "clone" || cmd === "init" || cmd === "init-db");
    if ((!EXEC_LONG_NAME_RE.test(canonicalLong) && !isTemplate && !EXEC_METAVAR_RE.test(longMatch[3] ?? "")) || (cmd === "column" && canonicalLong === "--command")) return;
    recordDiscoveredOption(found, seen, { cmd, longFlag: canonicalLong, ...(longMatch[1] !== undefined ? { shortChar: longMatch[1] } : {}) });
    return;
  }
  const shortOnly = /^\s{1,8}-([A-Za-z0-9])(?:\s*\[?=?(<\S+?>)\]?)(.*)$/u.exec(line);
  if (shortOnly?.[1] !== undefined && shortOnly[2] !== undefined && EXEC_METAVAR_RE.test(shortOnly[2])) {
    recordDiscoveredOption(found, seen, { cmd, shortChar: shortOnly[1] });
  }
}

function scanUsageLineForExec(cmd: string, line: string, found: DiscoveredExecOption[], seen: Set<string>): void {
  if (!/^\s*(?:usage:|or:|\s{10,}\[)/u.test(line)) return;
  for (const sm of line.matchAll(/(?<![A-Za-z0-9-])-([A-Za-z0-9])(?:\s*\[?=?(<\S+?>)\]?)/gu)) {
    if (sm[1] !== undefined && sm[2] !== undefined && EXEC_METAVAR_RE.test(sm[2])) recordDiscoveredOption(found, seen, { cmd, shortChar: sm[1] });
  }
  for (const lm of line.matchAll(/(--(?:\[no-\])?[a-z0-9][a-z0-9-]*)(?:\s*\[?=?(<\S+?>)\]?)/gu)) {
    if (lm[1] === undefined || lm[2] === undefined) continue;
    const canonicalLong = lm[1].startsWith("--[no-]") ? `--${lm[1].slice(7)}` : lm[1];
    if ((EXEC_LONG_NAME_RE.test(canonicalLong) || EXEC_METAVAR_RE.test(lm[2])) && !(cmd === "column" && canonicalLong === "--command")) {
      recordDiscoveredOption(found, seen, { cmd, longFlag: canonicalLong });
    }
  }
}

function extractExecOptionsFromGitHelp(cmd: string, helpText: string): readonly DiscoveredExecOption[] {
  const found: DiscoveredExecOption[] = [];
  const seen = new Set<string>();
  for (const line of helpText.split("\n")) {
    scanOptionLineForExec(cmd, line, found, seen);
    scanUsageLineForExec(cmd, line, found, seen);
  }
  return found;
}

function buildDeniedArgvsForOption(opt: DiscoveredExecOption): readonly (readonly string[])[] {
  const out: (readonly string[])[] = [];
  if (opt.longFlag !== undefined) {
    const prefix = opt.longFlag.length > 5 ? opt.longFlag.slice(0, opt.longFlag.length - 2) : opt.longFlag;
    out.push([opt.cmd, opt.longFlag, "echo pwn"], [opt.cmd, `${opt.longFlag}=echo pwn`], [opt.cmd, `${prefix}=echo pwn`]);
  }
  if (opt.shortChar !== undefined) {
    out.push([opt.cmd, `-${opt.shortChar}`, "echo pwn"], [opt.cmd, `-${opt.shortChar}echo pwn`], [opt.cmd, `-q${opt.shortChar}echo pwn`]);
  }
  return out;
}

it("机械对照本机 git help -a 与全部子命令 -h：所有取命令/程序/pager/pack/exec 的选项（含 =、短参连写、缩写）一律拒", async () => {
  const gitBin = await resolveRealBin("git");
  const allCmds = await listAllLocalGitSubcommands(gitBin);
  expect(allCmds.length).toBeGreaterThan(50);

  const perCmd = await mapWithConcurrency(allCmds, 16, async (cmd) =>
    extractExecOptionsFromGitHelp(cmd, await runHelpAsync(gitBin, [cmd, "-h"])),
  );
  const discovered = perCmd.flat();

  expect(discovered.some((d) => d.cmd === "grep" && d.shortChar === "O")).toBe(true);
  expect(discovered.some((d) => d.cmd === "fetch" && d.longFlag === "--upload-pack")).toBe(true);
  expect(discovered.some((d) => d.cmd === "clone" && d.shortChar === "u")).toBe(true);
  expect(discovered.some((d) => d.cmd === "archive" && d.longFlag === "--exec")).toBe(true);
  expect(discovered.some((d) => d.cmd === "rebase" && d.shortChar === "x")).toBe(true);
  expect(discovered.some((d) => d.cmd === "push" && d.longFlag === "--receive-pack")).toBe(true);

  for (const argv of discovered.flatMap(buildDeniedArgvsForOption)) {
    expect(resolveGitCommandSync(argv), `必须拒绝：git ${argv.join(" ")}`).toMatchObject({ kind: "deny" });
  }

  const syntheticHelp = [
    "usage: git status [-J <cmd>] [<pathspec>...]",
    "    -K <command>          run hook command",
    "    -q, --quiet           quiet",
  ].join("\n");
  const syntheticFound = extractExecOptionsFromGitHelp("status", syntheticHelp);
  expect(syntheticFound.some((d) => d.shortChar === "K")).toBe(true);
  expect(syntheticFound.some((d) => d.shortChar === "J")).toBe(true);
});

it("parseRealGhFlags 兼容 gh 2.103 反引号误抽 --选项 的布尔写法与 gh 2.105 写法", () => {
  const gh2103 = "FLAGS\n  -f, --force --hostname   Force\n      --succeed-on-no-caches --all   With --all\n  -h, --hostname string   Host\nINHERITED FLAGS\n      --help   Help";
  const gh2105 = "FLAGS\n  -f, --force[=true|false]   Force\n      --succeed-on-no-caches[=true|false]   With --all\n  -h, --hostname string   Host\nINHERITED FLAGS\n      --help[=true|false]   Help";
  const expected = { boolLong: ["--force", "--succeed-on-no-caches", "--help"], valLong: ["--hostname"] };
  expect(parseRealGhFlags(gh2103)).toEqual(expected);
  expect(parseRealGhFlags(gh2105)).toEqual(expected);
});

it("parseRealGhFlags 在新格式（含 [=true|false]）里把 --bar --foo 按带值算", () => {
  const newFmt = "FLAGS\n  -b, --bar --foo   Value for --foo\n      --value --field   Value for --field\n  -f, --force[=true|false]   Force\nINHERITED FLAGS\n      --help[=true|false]   Help";
  expect(parseRealGhFlags(newFmt)).toEqual({ boolLong: ["--force", "--help"], valLong: ["--bar", "--value"] });
});
