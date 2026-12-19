import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { createOwnerQuoteMatcher, formatRefToken } from "@orca-board/leak-scan";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  checkGitPushOwnerQuotes,
  collectGitPushQuoteFindings,
  formatOwnerQuoteGuardFailure,
  hasAnyGitAddedQuoteHit,
} from "./owner-quote-guard.ts";
import { runOwnerQuoteCli } from "./owner-quote.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const UpdateSchema = z.object({
  files: z.number().int().nonnegative(),
  bytesRead: z.number().int().nonnegative(),
  ms: z.number().nonnegative(),
});

const CheckSchema = z.object({
  matched: z.boolean(),
  mode: z.enum(["prose", "unstripped"]).nullable(),
  scoreUnits: z.number().nonnegative(),
  ms: z.number().nonnegative(),
});

async function invokeCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  stdinText = "",
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runOwnerQuoteCli({
    argv,
    env,
    readStdin: () => Promise.resolve(Buffer.from(stdinText, "utf8")),
    writeStdout: (s) => { stdout += s; },
    writeStderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

describe("owner-quote CLI", () => {
  it("supports --roots= and --cache-dir= forms and uses default HOME/XDG roots when omitted", async () => {
    const root = makeTempDir("oq-cli-");
    const home = join(root, "home");
    const xdgData = join(root, "xdg-data");
    const xdgCache = join(root, "xdg-cache");
    const quote = "每次发布之前都必须把全部自动化检查跑通并且确认没有漏掉任何一条测试";
    const agySwapRoot = join(xdgData, "agy-swap", "sessions", "7", "antigravity-cli");
    const agySwapFile = join(agySwapRoot, "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(agySwapFile), { recursive: true });
    writeFileSync(
      agySwapFile,
      `${JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>${quote}</USER_REQUEST>` })}\n`,
    );

    const env = { HOME: home, XDG_DATA_HOME: xdgData, XDG_CACHE_HOME: xdgCache };
    const r1 = await invokeCli(["update"], env);
    expect({ code: r1.code, stderr: r1.stderr }).toEqual({ code: 0, stderr: "" });
    expect(parseJson(r1.stdout.trim(), UpdateSchema).files).toBe(1);

    const r2 = await invokeCli(
      ["check", `--cache-dir=${join(root, "custom-cache")}`, `--roots=${agySwapRoot}`],
      env,
      `说明：${quote}`,
    );
    expect({ code: r2.code, stderr: r2.stderr }).toEqual({ code: 1, stderr: "" });
    expect(parseJson(r2.stdout.trim(), CheckSchema).matched).toBe(true);
  });

  it("returns exit code 2 without leaking paths or option arguments on invalid usage", async () => {
    const secretDir = "/tmp/unique-secret-root-path-999";
    let stdout = "";
    let stderr = "";
    const code = await runOwnerQuoteCli({
      argv: ["update", "--bogus", secretDir],
      writeStdout: (s) => { stdout += s; },
      writeStderr: (s) => { stderr += s; },
    });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).not.toContain(secretDir);
    expect(stderr).toContain("unknown_option");

    const tmp = makeTempDir("oq-bad-args-");
    const env = { HOME: tmp, XDG_CACHE_HOME: join(tmp, "cache"), XDG_CONFIG_HOME: join(tmp, "cfg") };
    for (const badArgv of [
      ["check", "--days=0"],
      ["update", "--days", "-3"],
      ["check", "--now=not-a-date"],
      ["check", "--exclude-file="],
    ]) {
      const argRun = await invokeCli(badArgv, env);
      expect(argRun.code).toBe(2);
      expect(argRun.stderr).not.toContain(tmp);
    }

    // Non-existent --exclude-file is treated as empty without leaking its path
    const missingExcludeRun = await invokeCli(["update", `--exclude-file=${secretDir}`], env);
    expect(missingExcludeRun.code).toBe(0);
    expect(missingExcludeRun.stdout).not.toContain(secretDir);
    expect(missingExcludeRun.stderr).not.toContain(secretDir);
  });
});

it("detects and locates git push file paths, branch names, and tag names without echoing quotes", () => {
  const pathQuote = "设置页里的通知开关默认要关掉，用户自己打开以后才发邮件，不要一上来就给人发一堆提醒";
  const branchQuote = "导入联系人的时候遇到重复的手机号不要直接覆盖，先列出来让人逐条确认保留哪一份再合并";
  const tagQuote = "评论区的回复改成按时间倒序排列，最新的放在最上面，被折叠的旧回复点开以后才加载全文";

  const matcher = createOwnerQuoteMatcher();
  for (const q of [pathQuote, branchQuote, tagQuote]) matcher.addOwnerMessage(q);
  const check = (text: string) => matcher.inspect(text);

  const sha = "1234567890abcdef1234567890abcdef12345678";
  const subjects = {
    commits: [
      {
        sha,
        shortSha: sha.slice(0, 8),
        message: "干净提交说明",
        addedPaths: [`${pathQuote}/README.md`, "docs/clean.md"],
        files: [{ path: `${pathQuote}/README.md`, addedLines: [{ lineNumber: 2, text: pathQuote }] }],
      },
    ],
    refs: [
      { kind: "branch" as const, name: branchQuote, refToken: formatRefToken(`refs/heads/${branchQuote}`) },
      { kind: "tag" as const, name: tagQuote, refToken: formatRefToken(`refs/tags/${tagQuote}`) },
    ],
    tags: [
      {
        sha,
        shortSha: sha.slice(0, 8),
        refToken: formatRefToken(`refs/tags/${tagQuote}`),
        tagName: tagQuote,
        message: "干净标签说明",
      },
    ],
    blobs: [],
  };

  expect(hasAnyGitAddedQuoteHit(subjects, check)).toBe(true);
  const findings = collectGitPushQuoteFindings(subjects, check);
  const formatted =
    formatOwnerQuoteGuardFailure({
      summary: "git push",
      actionVerb: "推",
      outcome: { kind: "matched", findings, passCode: "AbCdEf1234567890GhIjKlMnOpQrStUv", invalidPassProvided: false },
    }) ?? "";

  expect(findings.some((line) => line.includes("12345678") && /文件|路径|目录/u.test(line))).toBe(true);
  expect(findings.some((line) => /分支/u.test(line))).toBe(true);
  expect(findings.filter((line) => /标签/u.test(line))).toHaveLength(1);

  for (const q of [pathQuote, branchQuote, tagQuote]) {
    for (let i = 0; i + 6 <= q.length; i += 1) {
      expect(formatted.includes(q.slice(i, i + 6))).toBe(false);
    }
  }
});

it("skips zero-SHA remote branch and tag deletions without invoking git even when ref names contain quotes", async () => {
  const tmp = makeTempDir("oq-zero-sha-");
  const quoteRef = "设置页里的通知开关默认要关掉，用户自己打开以后才发邮件，不要一上来就给人发一堆提醒";
  const zero = "0".repeat(40);
  const nonZero = "a".repeat(40);

  const outcome = await checkGitPushOwnerQuotes({
    updates: [
      { localRef: "(delete)", localSha: zero, remoteRef: `refs/heads/${quoteRef}`, remoteSha: nonZero },
      { localRef: "(delete)", localSha: zero, remoteRef: `refs/tags/${quoteRef}`, remoteSha: nonZero },
    ],
    remoteName: "origin",
    remoteUrl: "https://example.invalid/org/repo.git",
    gitBin: "/nonexistent/git-should-not-run",
    cwd: tmp,
    gitEnv: { HOME: tmp },
    guardEnv: { HOME: tmp, XDG_CACHE_HOME: join(tmp, "cache") },
  });
  expect(outcome).toEqual({ kind: "clean" });
});
