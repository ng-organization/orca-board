// 对本机真 git / gh 逐个子命令跑帮助：真起几百个子进程，所以在 e2e 层。
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";
import {
  GENERATED_GH_NO_TEXT_WRITE_RULES,
  GENERATED_GH_READ_RULES,
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  analyzeGhCommand,
  resolveGitCommandSync,
  type CompactGhReadRuleTuple,
} from "../index.ts";
import { collectGitSubcommandHelps, parseRealGhFlags } from "./help-tables-test-fixture.ts";

type GitHelpCollector = (opts: {
  readonly gitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}) => Promise<{
  readonly listed: readonly string[];
  readonly ran: readonly { readonly cmd: string; readonly helpText: string }[];
  readonly skipped: readonly { readonly cmd: string; readonly reason: string }[];
}>;

function requireGitHelpCollector(fn: unknown): asserts fn is GitHelpCollector {
  if (typeof fn !== "function") throw new TypeError("help-tables-test-fixture.ts 尚未导出 collectGitSubcommandHelps");
}

const PROBE_BYTES = 4096;
const SHIM_HINTS: Readonly<Record<"git" | "gh", readonly string[]>> = {
  git: ["check-git-push.ts", "check-git-push.mjs", "git-push-shim.sh", "ORCA_BOARD_GIT_DEPTH", "tools/install-shims.ts"],
  gh: ["check-outbound-github.ts", "check-outbound-github.mjs", "ORCA_BOARD_GH_SHIM", "tools/install-shims.ts"],
};

async function readFileHeadUtf8(filePath: string, size: number): Promise<string> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, PROBE_BYTES));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function isRealNonShimBinary(candidate: string, hints: readonly string[]): Promise<boolean> {
  try {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) return false;
    await access(resolved, fsConstants.X_OK);
    if (info.size === 0) return true;
    const head = await readFileHeadUtf8(resolved, info.size);
    return !(head.startsWith("#!") && hints.some((h) => head.includes(h)));
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err) return false;
    throw err;
  }
}

async function resolveRealBin(name: "git" | "gh"): Promise<string> {
  const envVar = name === "gh" ? "ORCA_BOARD_REAL_GH" : "ORCA_BOARD_REAL_GIT";
  const hints = SHIM_HINTS[name];
  const explicit = process.env[envVar]?.trim();
  if (explicit !== undefined && explicit.length > 0 && (await isRealNonShimBinary(explicit, hints))) {
    return explicit;
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (await isRealNonShimBinary(candidate, hints)) return candidate;
  }
  throw new Error(`未找到真 ${name} 可执行文件（已跳过替身；也可通过 ${envVar} 指定）`);
}

function runHelpAsync(bin: string, args: readonly string[], requireSuccess = false): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      bin,
      args,
      { encoding: "utf8", timeout: 4000, env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" } },
      (err, stdout, stderr) => {
        const combined = `${stdout}\n${stderr}`;
        if (requireSuccess && err !== null) {
          rejectPromise(new Error(`${bin} ${args.join(" ")} 失败：${err.message}\n${combined}`));
          return;
        }
        resolvePromise(combined);
      },
    );
    child.stdin?.end();
  });
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = items[idx];
      if (item === undefined) break;
      results[idx] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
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
  const collector: unknown = collectGitSubcommandHelps;
  requireGitHelpCollector(collector);
  const { listed, ran, skipped } = await collector({ gitBin, env: process.env });
  expect(listed.length).toBeGreaterThan(50);
  expect(ran.length).toBeGreaterThan(50);

  const ranCmds = ran.map((entry) => entry.cmd);
  const skippedCmds = skipped.map((entry) => entry.cmd);
  expect(ranCmds.filter((cmd) => skippedCmds.includes(cmd))).toEqual([]);
  expect(ranCmds.length + skippedCmds.length).toBe(listed.length);
  expect([...ranCmds, ...skippedCmds].sort()).toEqual([...listed].sort());

  for (const subcmd of new Set([...skippedCmds, "gui--askpass", "gui--askyesno", "gui", "citool", "gitk"])) {
    expect(resolveGitCommandSync([subcmd]), `必须拒绝：git ${subcmd}`).toMatchObject({ kind: "deny" });
  }

  const discovered = ran.flatMap(({ cmd, helpText }) => extractExecOptionsFromGitHelp(cmd, helpText));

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

function assertUsageRepoPosMode(key: string, repoPosMode: 0 | 1 | 2 | undefined, text: string): void {
  const usageLine = /^USAGE\n\s+([^\n]+)/mu.exec(text)?.[1]?.trim() ?? "";
  const usageHasUrl = /<urls?>/u.test(usageLine);
  if (repoPosMode === 2) expect(usageHasUrl, `${key} 标为 repoPosMode=2 但 USAGE 不含 <url>`).toBe(true);
  if (repoPosMode === 0 && key !== "gist:view") expect(usageHasUrl, `${key} 标为 repoPosMode=0 但 USAGE 含 <url>`).toBe(false);
}

async function verifyGhTableAgainstRealHelp(
  ghBin: string,
  keys: readonly string[],
  table: Readonly<Record<string, CompactGhReadRuleTuple>>,
  bound: string,
): Promise<void> {
  const helpTexts = await mapWithConcurrency(keys, 16, async (key) => {
    const [group, action] = key.split(":");
    return {
      key,
      group: group ?? "",
      action: action ?? "",
      text: group !== undefined && action !== undefined ? await runHelpAsync(ghBin, [group, action, "--help"], true) : "",
    };
  });

  const missingFlags: string[] = [];
  for (const { key, group, action, text } of helpTexts) {
    expect(text, `真 gh ${group} ${action} --help 应返回完整帮助`).toMatch(/^USAGE$/mu);
    const tuple = table[key];
    expect(tuple, `缺少生成表项：${key}`).toBeDefined();
    assertUsageRepoPosMode(key, tuple?.[4], text);
    const boolLongSet = new Set((tuple?.[0] ?? "").split(" ").filter(Boolean));
    const valLongSet = new Set((tuple?.[1] ?? "").split(" ").filter(Boolean));
    const real = parseRealGhFlags(text);
    for (const f of real.valLong) { if (!valLongSet.has(f)) missingFlags.push(`${key} valLong ${f}`); }
    for (const f of real.boolLong) { if (!boolLongSet.has(f)) missingFlags.push(`${key} boolLong ${f}`); }
    expect(
      analyzeGhCommand([group, action, "--nonexistent-future-flag-xyz"], { boundRepo: bound }),
      `${key} 未知选项必须 fail-closed`,
    ).toMatchObject({ kind: "deny", code: "unrecognized_flag" });
  }
  expect(missingFlags, `漏掉真实 gh --help 选项：\n${missingFlags.join("\n")}`).toEqual([]);
}

it("机械对照本机真 gh 读子命令与无文字写子命令 --help：选项表完整同步、跨仓/路径穿越全拒", async () => {
  const ghBin = await resolveRealBin("gh");
  const bound = "ng-technology-llc/orca-board";
  await verifyGhTableAgainstRealHelp(ghBin, [...GH_SAFE_READ_SUBCOMMANDS], GENERATED_GH_READ_RULES, bound);
  await verifyGhTableAgainstRealHelp(ghBin, [...GH_NO_TEXT_WRITE_SUBCOMMANDS], GENERATED_GH_NO_TEXT_WRITE_RULES, bound);

  for (const args of [
    ["repo", "view", "-b", bound, "other-org/private"],
    ["repo", "view", bound, "other-org/private"],
    ["repo", "clone", bound, "./dir", "extra-arg"],
    ["pr", "view", "https://github.com/other-org/private/pull/1"],
    ["api", "-X", "POST", `repos/${bound}/../../other/repo/issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/%2e%2e/other/repo/issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/./issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/issues%2f1`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}\\..\\other`, "-f", "body=x"],
  ]) {
    expect(analyzeGhCommand(args, { boundRepo: bound }), `绑定仓库下必须拒绝：gh ${args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "repo_mismatch",
    });
  }

  for (const safeArgs of [
    ["pr", "view", "feat/166-outbound-args"],
    ["pr", "checks", "feat/166-outbound-args"],
    ["pr", "diff", "feat/166-outbound-args"],
    ["search", "code", "packages/outbound-args", "-R", bound],
    ["release", "verify-asset", "v1.0.0", "dist/app.tar.gz", "-R", bound],
  ]) {
    expect(analyzeGhCommand(safeArgs, { boundRepo: bound }), `含斜杠分支名/路径/搜索词必须放行：gh ${safeArgs.join(" ")}`).toMatchObject({
      kind: "passthrough",
    });
  }
});
