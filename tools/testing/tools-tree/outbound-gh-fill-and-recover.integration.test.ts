import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkGhInvocation, type GuardDeps } from "../../check-outbound-github.ts";
import { readLocalGitFillMessages } from "../../guard/outbound-github/gh-git-fill.ts";
import { OWNER_QUOTE_PASS_ENV } from "../../guard/owner-quote/owner-quote-guard.ts";

const SYNTHETIC_QUOTE =
  "导出的对账单文件名里要带上月份和账户尾号，同一个月重复导出时在后面追加序号而不是直接覆盖";
const CLEAN_NOTE = "整理了发布脚本的参数顺序并补上单元测试，跑过一遍都是绿的";

let workDir: string;
let repoDir: string;
let homeDir: string;
let realGit: string;
let gitEnv: Record<string, string>;

function git(args: readonly string[]): string {
  return execFileSync(realGit, args, { cwd: repoDir, env: gitEnv, encoding: "utf8" }).trim();
}

function commitBranch(branch: string, message: string): void {
  git(["checkout", "-q", "-b", branch, "main"]);
  writeFileSync(join(repoDir, `${branch}.txt`), "clean\n", "utf8");
  git(["add", `${branch}.txt`]);
  git(["commit", "-q", "-m", message]);
}

function encodeUtf16Be(text: string): Buffer {
  const copy = Buffer.from(text, "utf16le");
  copy.swap16();
  return copy;
}

beforeEach(() => {
  realGit = resolveNonShimGitBinary("git", process.env);
  workDir = mkdtempSync(join(tmpdir(), "orca-gh-fill-recover-int-"));
  repoDir = join(workDir, "repo");
  homeDir = join(workDir, "home");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const transcript = join(homeDir, ".claude", "projects", "-int-repo", "s1.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: "user", message: { role: "user", content: SYNTHETIC_QUOTE } })}\n`,
    "utf8",
  );

  gitEnv = {
    HOME: homeDir,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    XDG_DATA_HOME: join(workDir, "xdg-data"),
    XDG_CACHE_HOME: join(workDir, "xdg-cache"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    ORCA_BOARD_REAL_GIT: realGit,
    ORCA_BOARD_PRIVATE_GITLEAKS: join(workDir, "fake-priv.toml"),
  };
  writeFileSync(gitEnv["ORCA_BOARD_PRIVATE_GITLEAKS"] ?? "", "", "utf8");

  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", "https://github.com/fake-owner/fake-repo.git"]);
  writeFileSync(join(repoDir, "README.md"), "base\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "init"]);

  commitBranch("feat-clean", `整理说明\n\n${CLEAN_NOTE}`);
  commitBranch("feat-quote", `整理导出\n\n按要求：${SYNTHETIC_QUOTE}。`);
  git(["checkout", "-q", "feat-clean"]);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function buildDeps(extraEnv?: Readonly<Record<string, string>>): GuardDeps {
  const env = { ...gitEnv, ...extraEnv };
  return {
    env,
    homeDir,
    cwd: repoDir,
    stdinIsTTY: true,
    readStdinBytes: () => Promise.resolve(Buffer.alloc(0)),
    readFileBytes: (fp) => readFile(fp),
    readGitFillMessages: (baseBranch, headBranch) =>
      readLocalGitFillMessages({
        cwd: repoDir,
        env,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(headBranch !== undefined ? { headBranch } : {}),
      }),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    runGitleaksStdin: ({ input }) => {
      const text = input.toString("utf8");
      if (text.includes("fake-host-alpha-88")) {
        return Promise.resolve({
          kind: "leaks",
          findings: [{ RuleID: "fake-private-host", StartLine: 1 }],
        });
      }
      return Promise.resolve({ kind: "clean" });
    },
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: () => Promise.resolve({ exitCode: 0, signal: null }),
  };
}

it("readLocalGitFillMessages reads target --head branch including matching owner:branch", async () => {
  const quoteMsg = await readLocalGitFillMessages({ cwd: repoDir, env: gitEnv, headBranch: "feat-quote" });
  expect(quoteMsg).toContain(SYNTHETIC_QUOTE);

  const sameOwnerMsg = await readLocalGitFillMessages({
    cwd: repoDir,
    env: gitEnv,
    headBranch: "fake-owner:feat-clean",
    baseBranch: "main",
  });
  expect(sameOwnerMsg).toContain(CLEAN_NOTE);
  expect(sameOwnerMsg).not.toContain(SYNTHETIC_QUOTE);
});

it("readLocalGitFillMessages fails closed on missing, invalid, or cross-fork --head refs", async () => {
  for (const badHead of ["", "no-such-branch", "other-owner:feat-clean", "other-owner:missing", "-bad"]) {
    await expect(
      readLocalGitFillMessages({ cwd: repoDir, env: gitEnv, headBranch: badHead }),
    ).rejects.toThrow();
  }
});

it("checkGhInvocation uses --head branch commit messages instead of current HEAD for --fill", async () => {
  // HEAD is on feat-clean while --head points to feat-quote -> blocked
  expect((await checkGhInvocation(["pr", "create", "--fill", "-H", "feat-quote"], buildDeps())).action).toBe("deny");
  // HEAD is on feat-quote while --head points to feat-clean -> allowed
  git(["checkout", "-q", "feat-quote"]);
  expect((await checkGhInvocation(["pr", "create", "-dfH", "feat-clean", "-B", "main"], buildDeps())).action).toBe("allow");
});

it("checkGhInvocation catches leaks in pure ASCII UTF-8 with control chars and BOM-less UTF-16 with ANSI codes", async () => {
  let realGhCalls = 0;
  const spyDeps = (): GuardDeps => ({
    ...buildDeps(),
    execRealGh: () => {
      realGhCalls += 1;
      return Promise.resolve({ exitCode: 0, signal: null });
    },
  });

  // Pure ASCII with C0 control chars; old single-encoding heuristic misdecoded this as garbled UTF-16LE.
  const utf8CtrlFile = join(workDir, "utf8-ctrl.txt");
  writeFileSync(utf8CtrlFile, "note\vfake-host-alpha-88 \x1bplan", "utf8");
  expect((await checkGhInvocation(["pr", "comment", "1", "--body-file", utf8CtrlFile], spyDeps())).action).toBe("deny");

  const utf16AnsiFile = join(workDir, "utf16-ansi.txt");
  writeFileSync(utf16AnsiFile, Buffer.from(`\x1b[31m${SYNTHETIC_QUOTE}\x1b[0m`, "utf16le"));
  expect((await checkGhInvocation(["pr", "comment", "1", "--body-file", utf16AnsiFile], spyDeps())).action).toBe("deny");
  expect(realGhCalls).toBe(0);

  const cleanUtf8File = join(workDir, "clean-utf8.txt");
  writeFileSync(cleanUtf8File, CLEAN_NOTE, "utf8");
  expect((await checkGhInvocation(["pr", "comment", "1", "--body-file", cleanUtf8File], buildDeps())).action).toBe("allow");

  const cleanUtf16File = join(workDir, "clean-utf16.txt");
  writeFileSync(cleanUtf16File, Buffer.from(CLEAN_NOTE, "utf16le"));
  expect((await checkGhInvocation(["pr", "comment", "1", "--body-file", cleanUtf16File], buildDeps())).action).toBe("allow");
});

it("checkGhInvocation inspects --recover files across UTF-8 and UTF-16 encodings and binds pass codes to recover contents", async () => {
  const recoverFile = join(workDir, "recover.json");
  const dirtyPayload = JSON.stringify({ Title: "导出优化", Body: `按要求：${SYNTHETIC_QUOTE}。` });
  writeFileSync(recoverFile, encodeUtf16Be(dirtyPayload));

  const first = await checkGhInvocation(["pr", "create", "--recover", recoverFile], buildDeps());
  expect(first.action).toBe("deny");
  const reason = first.action === "deny" ? first.reason : "";
  const codeMatch = new RegExp(`${OWNER_QUOTE_PASS_ENV}=([A-Za-z0-9_-]+)`, "u").exec(reason);
  const code = codeMatch?.[1] ?? "";
  expect(code.length).toBeGreaterThan(15);

  const bypassed = await checkGhInvocation(
    ["pr", "create", "--recover", recoverFile],
    buildDeps({ [OWNER_QUOTE_PASS_ENV]: code }),
  );
  expect(bypassed.action).toBe("allow");

  // Modifying recover file invalidates old pass code
  writeFileSync(
    recoverFile,
    Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(JSON.stringify({ Title: "导出优化（改）", Body: `按要求：${SYNTHETIC_QUOTE}。补充一句。` }), "utf16le"),
    ]),
  );
  const afterEdit = await checkGhInvocation(
    ["pr", "create", "--recover", recoverFile],
    buildDeps({ [OWNER_QUOTE_PASS_ENV]: code }),
  );
  expect(afterEdit.action).toBe("deny");

  // UTF-16 LE without BOM containing private word is caught by gitleaks virtual payload
  const privFile = join(workDir, "recover-priv.json");
  writeFileSync(
    privFile,
    Buffer.from(JSON.stringify({ Title: "部署检查", Body: "target is fake-host-alpha-88" }), "utf16le"),
  );
  expect((await checkGhInvocation(["issue", "create", `--recover=${privFile}`], buildDeps())).action).toBe("deny");
});
