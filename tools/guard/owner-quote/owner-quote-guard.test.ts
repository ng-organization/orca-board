import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { OwnerQuoteCacheError, updateOwnerQuoteCache } from "@orca-board/leak-scan";
import {
  OWNER_QUOTE_PASS_ENV,
  buildGhOutboundPassScope,
  buildGitPushPassScope,
  issueOwnerQuotePass,
  verifyOwnerQuotePass,
} from "./owner-quote-pass.ts";
import {
  checkGhOutboundOwnerQuotes,
  formatOwnerQuoteGuardFailure,
  formatSafeOwnerQuoteError,
} from "./owner-quote-guard.ts";
import { runOutboundLeakAndQuoteChecks } from "../outbound-github/gh-exec.ts";
import { selectGhCandidateRemoteNames } from "./owner-quote-public-main.ts";

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "orca-owner-quote-guard-unit-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

it("放行码使用本机 0600 盐做 HMAC 绑定：只认同一推送/外发、不含原话、换目标或内容立即失效", () => {
  const cacheDir = join(tempDir, "cache");
  const verify = (code: string | undefined, scope: string): string =>
    verifyOwnerQuotePass({ env: code === undefined ? {} : { [OWNER_QUOTE_PASS_ENV]: code }, cacheDir, scope });
  const push = { remoteName: "origin", remoteUrl: "https://example.invalid/org/repo.git" };
  const update = { localRef: "refs/heads/main", localSha: "a".repeat(40), remoteRef: "refs/heads/main", remoteSha: "0".repeat(40) };
  const gitScope = buildGitPushPassScope({ ...push, updates: [update] });

  // 尚无盐文件时任何伪造放行码都应判无效，且不提前创建密钥文件
  expect(verify("AAAAAAAAAAAAAAAAAAAA", gitScope)).toBe("invalid");
  expect(existsSync(join(cacheDir, "pass-secret.key"))).toBe(false);

  const code = issueOwnerQuotePass({ cacheDir, scope: gitScope });
  expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/u);
  expect(statSync(join(cacheDir, "pass-secret.key")).mode & 0o777).toBe(0o600);
  expect([verify(undefined, gitScope), verify(code, gitScope), verify(`${code}x`, gitScope)]).toEqual(["missing", "valid", "invalid"]);

  // 换提交、目标分支、远端旧提交、远端名、远端网址均失效
  const otherPushes = [
    { ...push, updates: [{ ...update, localSha: "b".repeat(40) }] },
    { ...push, updates: [{ ...update, remoteRef: "refs/heads/side" }] },
    { ...push, updates: [{ ...update, remoteSha: "c".repeat(40) }] },
    { ...push, remoteName: "mirror", updates: [update] },
    { ...push, remoteUrl: "https://example.invalid/org/other.git", updates: [update] },
  ];
  expect(otherPushes.map((p) => verify(code, buildGitPushPassScope(p)))).toEqual(otherPushes.map(() => "invalid"));

  // gh 放行码绑定命令、外发内容与工作目录，且绝不含原话
  const quote = "发布之前先把测试环境里的旧数据全部清掉，再用新的种子数据从头跑一遍完整的回归测试";
  const gh = { args: ["pr", "comment", "5", "--body-file", "note.md"], parts: [{ label: "引用文件 note.md", text: quote }], cwd: "/repo/a" };
  const ghCode = issueOwnerQuotePass({ cacheDir, scope: buildGhOutboundPassScope(gh) });
  expect(ghCode).not.toContain("发布");
  expect(verify(ghCode, buildGhOutboundPassScope(gh))).toBe("valid");
  const otherSends = [
    { ...gh, parts: [{ label: "引用文件 note.md", text: `${quote}（补充）` }] },
    { ...gh, args: ["pr", "comment", "6", "--body-file", "note.md"] },
    { ...gh, cwd: "/repo/b" },
    { ...gh, targetRepo: "other-org/other-repo" },
  ];
  expect(otherSends.map((o) => verify(ghCode, buildGhOutboundPassScope(o)))).toEqual(otherSends.map(() => "invalid"));
});

it("缓存锁超时时按 fail-closed 报错，写清本工具链占锁者或外部未登记进程且不泄路径", () => {
  const busyMsg = formatSafeOwnerQuoteError(new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY"), "推");
  expect(busyMsg).toContain("等待锁超时");
  expect(busyMsg).toContain("SQLITE_BUSY");
  expect(busyMsg).toContain("未登记");
  expect(busyMsg).toContain("不能查就不推");

  const registeredHolderMsg = formatSafeOwnerQuoteError(
    new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY", {
      kind: "toolchain",
      pid: 42424,
      operation: "update",
    }),
    "发",
  );
  expect(registeredHolderMsg).toContain("pid=42424");
  expect(registeredHolderMsg).toContain("同步更新原话库");
  expect(registeredHolderMsg).toContain("SQLITE_BUSY");
  expect(registeredHolderMsg).toContain("不能查就不发");

  const repairHolderMsg = formatSafeOwnerQuoteError(
    new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY", {
      kind: "toolchain",
      pid: 51515,
      operation: "repair",
    }),
    "发",
  );
  expect(repairHolderMsg).toContain("pid=51515");
  expect(repairHolderMsg).toContain("修复原话库索引");
  expect(repairHolderMsg).not.toContain("布隆过滤器");

  const candidates = [{ pid: 61616, operation: "update" }, { pid: 71717, operation: "init" }] as const;
  const unconfirmed = new OwnerQuoteCacheError("cache_io_error", "SQLITE_BUSY", { kind: "unconfirmed", candidates });
  expect(formatSafeOwnerQuoteError(unconfirmed, "发")).toMatch(/SQLITE_BUSY.*pid=61616，操作：同步更新原话库；pid=71717，操作：初始化原话库.*未登记的外部或未知进程.*不能查就不发/u);

  const unregisteredHolderMsg = formatSafeOwnerQuoteError(
    new OwnerQuoteCacheError("cache_io_error", "SQLITE_LOCKED", { kind: "unregistered" }),
    "发",
  );
  expect(unregisteredHolderMsg).toContain("未登记");
  expect(unregisteredHolderMsg).toContain("SQLITE_LOCKED");
  expect(unregisteredHolderMsg).toContain("不能查就不发");

  const dirMsg = formatSafeOwnerQuoteError(new OwnerQuoteCacheError("cache_dir_unavailable", "EACCES"), "发");
  expect(dirMsg).toContain("cache_dir_unavailable:EACCES");
  expect(dirMsg).toContain("不能查就不发");
});

it("排除清单异常与缓存目录被普通文件占用时均按 fail-closed 报错且不泄路径、不打放行码", async () => {
  const invalidExcludeMsg = formatSafeOwnerQuoteError(new OwnerQuoteCacheError("exclude_list_invalid"), "推");
  expect(invalidExcludeMsg).toContain("exclude_list_invalid");
  expect(invalidExcludeMsg).toContain("不能查就不推");

  const unreadableExcludeMsg = formatSafeOwnerQuoteError(
    new OwnerQuoteCacheError("exclude_list_unreadable", "EACCES"),
    "发",
  );
  expect(unreadableExcludeMsg).toContain("exclude_list_unreadable:EACCES");
  expect(unreadableExcludeMsg).toContain("不能查就不发");

  // 用普通文件占住 XDG_CACHE_HOME，验证真实检查返回 error（不放行、不打放行码、不泄路径）
  const blockedCacheFile = join(tempDir, "not-a-dir");
  writeFileSync(blockedCacheFile, "blocker", "utf8");
  const outcome = await checkGhOutboundOwnerQuotes({
    args: ["issue", "comment", "1", "--body", "普通评论"],
    parts: [{ label: "--body", text: "普通评论" }],
    cwd: tempDir,
    env: { HOME: tempDir, XDG_CACHE_HOME: blockedCacheFile },
  });
  expect(outcome.kind).toBe("error");
  const formatted = formatOwnerQuoteGuardFailure({
    summary: "gh issue comment",
    actionVerb: "发",
    outcome,
  });
  expect(formatted).not.toBeNull();
  expect(formatted).toContain("不能查就不发");
  expect(formatted).not.toContain(blockedCacheFile);
  expect(formatted).not.toContain(OWNER_QUOTE_PASS_ENV);
});

it("先完成 gitleaks 扫描再进入同步的原话库检查，避免原话库等锁阻塞事件循环把 gitleaks 误报为超时", async () => {
  const events: string[] = [];
  let gitleaksFinishedBeforeQuoteCheck = false;
  const deny = await runOutboundLeakAndQuoteChecks({
    summary: "gh pr comment",
    args: ["pr", "comment", "1", "--body", "hello"],
    parts: [{ label: "--body", text: "hello" }],
    cwd: tempDir,
    env: { HOME: tempDir },
    privateConfigPath: join(tempDir, "priv.toml"),
    runGitleaksStdin: async ({ mode }) => {
      await Promise.resolve();
      events.push(`gitleaks:${mode}`);
      return { kind: "clean" };
    },
    checkOwnerQuotes: () => {
      gitleaksFinishedBeforeQuoteCheck =
        events.includes("gitleaks:default") && events.includes("gitleaks:private");
      events.push("owner-quote");
      return { kind: "error", message: "原话库正被其他进程占用、等待锁超时（SQLITE_BUSY），不能查就不发。" };
    },
  });
  expect(gitleaksFinishedBeforeQuoteCheck).toBe(true);
  expect(events).toEqual(["gitleaks:default", "gitleaks:private", "owner-quote"]);
  expect(deny).not.toBeNull();
  expect(deny).toContain("SQLITE_BUSY");
  expect(deny).not.toContain("gitleaks 扫描超时");
});

it("审查二轮 #3：原话库 SQLite 写库出错时按原话库故障拦下，不误报成对话文件读不了", async () => {
  const homeDir = join(tempDir, "home");
  const xdgCache = join(tempDir, "xdg-cache");
  const sessionFile = join(homeDir, ".claude", "projects", "-repo", "s1.jsonl");
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "user", message: { role: "user", content: "发布之前先把测试环境里的旧数据全部清掉，再用新的种子数据从头跑一遍完整的回归测试" } })}\n`,
    "utf8",
  );
  const cacheDir = join(xdgCache, "orca-board", "owner-quote");
  updateOwnerQuoteCache({ roots: [join(homeDir, ".claude")], cacheDir });

  // 追加一条新原话迫使同步写库，同时在 SQLite postings 表注入写库异常（对话文件本身完全可读）
  appendFileSync(
    sessionFile,
    `${JSON.stringify({ type: "user", message: { role: "user", content: "导入联系人的时候遇到重复的手机号不要直接覆盖，先列出来让人逐条确认保留哪一份再合并" } })}\n`,
    "utf8",
  );
  const dbPath = join(cacheDir, "owner-quote.sqlite");
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.exec(
      "CREATE TRIGGER fail_postings_insert BEFORE INSERT ON postings BEGIN SELECT RAISE(ABORT, 'simulated sqlite write failure'); END;",
    );
  } finally {
    rawDb.close();
  }
  const outcome = await checkGhOutboundOwnerQuotes({
    args: ["issue", "comment", "1", "--body", "干净文字"],
    parts: [{ label: "--body", text: "干净文字" }],
    cwd: tempDir,
    env: { HOME: homeDir, XDG_CACHE_HOME: xdgCache },
  });
  expect(outcome.kind).toBe("error");
  if (outcome.kind !== "error") {
    throw new Error(`Expected error outcome, got ${outcome.kind}`);
  }
  expect(outcome.message).toContain("原话库不可用");
  expect(outcome.message).not.toContain("对话文件或目录无法读取");
  expect(outcome.message).not.toContain(homeDir);
  expect(outcome.message).not.toContain(xdgCache);
});

const [NEW_REPO, OLD_REPO] = ["fake-new-org/fake-repo", "fake-old-org/fake-repo"];
const OLD_ORIGIN = { name: "origin", url: `https://github.com/${OLD_REPO}.git` };

it.each([
  { label: "目标是新地址、远端还是旧地址", remotes: [OLD_ORIGIN], target: NEW_REPO, expected: ["origin"] },
  { label: "目标是旧地址、远端是新地址", remotes: [{ name: "origin", url: `git@github.com:${NEW_REPO}.git` }], target: OLD_REPO, expected: ["origin"] },
  { label: "精确匹配的排在曾用地址前面", remotes: [OLD_ORIGIN, { name: "upstream", url: `https://github.com/${NEW_REPO}.git` }], target: NEW_REPO, expected: ["upstream", "origin"] },
  { label: "集合以外的仓库不认", remotes: [OLD_ORIGIN], target: "other-org/other-repo", expected: [] },
  { label: "曾用地址里有非法的就整个不扩大", remotes: [OLD_ORIGIN], target: NEW_REPO, aliases: `${OLD_REPO},bad-alias`, expected: [] },
])("selectGhCandidateRemoteNames 按绑定仓库和曾用地址找远端：$label", ({ remotes, target, aliases, expected }) => {
  expect(selectGhCandidateRemoteNames(remotes, target, undefined, { boundRepo: NEW_REPO, boundRepoAliases: aliases ?? OLD_REPO })).toEqual(expected);
});
