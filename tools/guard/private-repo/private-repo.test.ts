import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runPrePushLeakAndQuoteChecks } from "../git-push/git-push-exec.ts";
import {
  DEFAULT_VISIBILITY_TIMEOUT_MS,
  checkPrivateGitHubPushTarget,
  isVerifiedPrivateRepoResponse,
  parseGitHubRemoteRepo,
  runGhVisibilityCommand,
  type GhVisibilityRunOutcome,
} from "./private-repo.ts";

let tempDir: string;
let fakeGhPath: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-private-repo-unit-"));
  fakeGhPath = join(tempDir, "gh");
  await writeFile(fakeGhPath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(fakeGhPath, 0o755);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

it("parseGitHubRemoteRepo 只认显式的 github.com HTTPS/SSH/SCP 远端", () => {
  expect(parseGitHubRemoteRepo("git@github.com:Org/Ops-Private.git")?.canonical).toBe(
    "github.com/org/ops-private",
  );
  expect(parseGitHubRemoteRepo("ssh://git@github.com/Org/Ops-Private.git")?.canonical).toBe(
    "github.com/org/ops-private",
  );
  expect(parseGitHubRemoteRepo("https://github.com/Org/Ops-Private.git")?.canonical).toBe(
    "github.com/org/ops-private",
  );
  expect(parseGitHubRemoteRepo("https://github.com/Org/Ops-Private")?.canonical).toBe(
    "github.com/org/ops-private",
  );

  for (const rejected of [
    "",
    "org/ops-private",
    "relative/bare.git",
    "/tmp/ops-private.git",
    "file:///tmp/ops-private.git",
    "http://github.com/org/ops-private.git",
    "git@git.example.invalid:org/ops-private.git",
    "ssh://git@github.com:2222/org/ops-private.git",
    "https://user@github.com/org/ops-private.git",
    "git@github.com:org/ops-private/extra.git",
  ]) {
    expect(parseGitHubRemoteRepo(rejected), `应拒绝远端：${rejected}`).toBeNull();
  }
});

it("isVerifiedPrivateRepoResponse 仅在 visibility=PRIVATE 且仓库与主机完全匹配时放行", () => {
  const target = parseGitHubRemoteRepo("git@github.com:Acme/Ops-Private.git");
  expect(target).not.toBeNull();
  if (target === null) return;

  expect(
    isVerifiedPrivateRepoResponse(
      JSON.stringify({
        visibility: "PRIVATE",
        nameWithOwner: "Acme/Ops-Private",
        url: "https://github.com/Acme/Ops-Private",
      }),
      target,
    ),
  ).toEqual({ isPrivate: true, repo: "github.com/acme/ops-private" });

  for (const [label, body] of [
    ["公开仓库", JSON.stringify({ visibility: "PUBLIC", nameWithOwner: "Acme/Ops-Private", url: "https://github.com/Acme/Ops-Private" })],
    ["内部仓库", JSON.stringify({ visibility: "INTERNAL", nameWithOwner: "Acme/Ops-Private", url: "https://github.com/Acme/Ops-Private" })],
    ["缺 visibility", JSON.stringify({ nameWithOwner: "Acme/Ops-Private", url: "https://github.com/Acme/Ops-Private" })],
    ["未知 visibility", JSON.stringify({ visibility: "SECRET_TIER", nameWithOwner: "Acme/Ops-Private", url: "https://github.com/Acme/Ops-Private" })],
    ["缺 url", JSON.stringify({ visibility: "PRIVATE", nameWithOwner: "Acme/Ops-Private" })],
    ["主机不匹配", JSON.stringify({ visibility: "PRIVATE", nameWithOwner: "Acme/Ops-Private", url: "https://git.example.invalid/Acme/Ops-Private" })],
    ["仓库名不匹配", JSON.stringify({ visibility: "PRIVATE", nameWithOwner: "Acme/Other", url: "https://github.com/Acme/Other" })],
    ["非法 JSON", "<!DOCTYPE html>502</html>"],
    ["空输出", ""],
  ] as const) {
    expect(isVerifiedPrivateRepoResponse(body, target).isPrivate, label).toBe(false);
  }
});

it("checkPrivateGitHubPushTarget 使用可信 ORCA_BOARD_REAL_GH 并固定 GH_HOST 与合理超时", async () => {
  const seenCalls: Array<{
    readonly ghBin: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  }> = [];
  const fakeRun = (params: {
    readonly ghBin: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  }): Promise<GhVisibilityRunOutcome> => {
    seenCalls.push(params);
    return Promise.resolve({
      ok: true,
      stdout: JSON.stringify({
        visibility: "PRIVATE",
        nameWithOwner: "acme/ops-private",
        url: "https://github.com/acme/ops-private",
      }),
    });
  };

  const res = await checkPrivateGitHubPushTarget({
    remoteUrl: "git@github.com:acme/ops-private.git",
    guardEnv: { ORCA_BOARD_REAL_GH: fakeGhPath },
    gitEnv: { HOME: tempDir, GH_HOST: "evil.example.invalid" },
    selfGhScriptPaths: [],
    runGh: fakeRun,
  });
  expect(res).toEqual({ isPrivate: true, repo: "github.com/acme/ops-private" });
  expect(seenCalls).toHaveLength(1);
  expect(seenCalls[0]?.ghBin).toBe(fakeGhPath);
  expect(seenCalls[0]?.args).toEqual([
    "repo",
    "view",
    "github.com/acme/ops-private",
    "--json",
    "visibility,nameWithOwner,url",
  ]);
  expect(seenCalls[0]?.env["GH_HOST"]).toBe("github.com");
  expect(seenCalls[0]?.timeoutMs).toBe(DEFAULT_VISIBILITY_TIMEOUT_MS);
  expect(DEFAULT_VISIBILITY_TIMEOUT_MS).toBeLessThan(12_000);
});

it("checkPrivateGitHubPushTarget 在缺 ORCA_BOARD_REAL_GH、不可信路径或 gh 失败时一律 fail-closed", async () => {
  let called = false;
  const neverRun = (): Promise<GhVisibilityRunOutcome> => {
    called = true;
    return Promise.resolve({ ok: true, stdout: "{}" });
  };

  expect(
    (
      await checkPrivateGitHubPushTarget({
        remoteUrl: "git@github.com:acme/ops-private.git",
        guardEnv: {},
        gitEnv: {},
        selfGhScriptPaths: [],
        runGh: neverRun,
      })
    ).isPrivate,
  ).toBe(false);
  expect(called).toBe(false);

  expect(
    (
      await checkPrivateGitHubPushTarget({
        remoteUrl: "git@git.example.invalid:acme/ops-private.git",
        guardEnv: { ORCA_BOARD_REAL_GH: fakeGhPath },
        gitEnv: {},
        selfGhScriptPaths: [],
        runGh: neverRun,
      })
    ).isPrivate,
  ).toBe(false);
  expect(called).toBe(false);

  await chmod(fakeGhPath, 0o777);
  expect(
    (
      await checkPrivateGitHubPushTarget({
        remoteUrl: "git@github.com:acme/ops-private.git",
        guardEnv: { ORCA_BOARD_REAL_GH: fakeGhPath },
        gitEnv: {},
        selfGhScriptPaths: [],
        runGh: neverRun,
      })
    ).isPrivate,
  ).toBe(false);
  expect(called).toBe(false);

  await chmod(fakeGhPath, 0o755);
  expect(
    (
      await checkPrivateGitHubPushTarget({
        remoteUrl: "git@github.com:acme/ops-private.git",
        guardEnv: { ORCA_BOARD_REAL_GH: fakeGhPath },
        gitEnv: {},
        selfGhScriptPaths: [],
        runGh: () => Promise.resolve({ ok: false, reason: "timeout" }),
      })
    ).isPrivate,
  ).toBe(false);
});

it("runGhVisibilityCommand 在 gh 启动报错时把错误消息带进 reason", async () => {
  const missingGhPath = join(tempDir, "missing-gh");
  const outcome = await runGhVisibilityCommand({
    ghBin: missingGhPath,
    args: ["repo", "view", "github.com/acme/ops-private"],
    cwd: tempDir,
    env: {},
    timeoutMs: 2_000,
  });
  expect(outcome.ok).toBe(false);
  const reason = outcome.ok ? "" : outcome.reason;
  expect(reason).toContain("无法运行 gh 校验仓库可见性：");
  expect(reason).toContain("ENOENT");
});

async function writeFakeGitleaksForPrivateCheck(
  binPath: string,
  mode: "private-leak" | "clean",
): Promise<void> {
  const body = `#!${process.execPath}
const args = process.argv.slice(2);
const isPrivate = args.includes("--config");
const exitIdx = args.indexOf("--exit-code");
const leakExit = exitIdx >= 0 ? Number(args[exitIdx + 1]) : 1;
if (${JSON.stringify(mode)} === "private-leak" && isPrivate) {
  process.stdout.write(JSON.stringify([{ RuleID: "test-private-word", Description: "private word hit", File: "notes.txt", StartLine: 1 }]));
  process.exit(leakExit);
}
process.stdout.write("[]");
process.exit(0);
`;
  await writeFile(binPath, body, "utf8");
  await chmod(binPath, 0o755);
}

const ZERO_SHA = "0".repeat(40);
const NON_ZERO_SHA = "a".repeat(40);

async function setupPrePushCheckFixture(gitleaksMode: "private-leak" | "clean"): Promise<{
  readonly ghMarker: string;
  readonly fakeGitleaks: string;
  readonly commonParams: Parameters<typeof runPrePushLeakAndQuoteChecks>[0];
}> {
  const ghMarker = join(tempDir, "gh-called.txt");
  const recordedGhPath = join(tempDir, "recorded-gh");
  await writeFile(recordedGhPath, `#!/bin/sh\necho called >> "${ghMarker}"\nexit 1\n`, "utf8");
  await chmod(recordedGhPath, 0o755);

  const fakeGitPath = join(tempDir, "fake-git");
  await writeFile(
    fakeGitPath,
    '#!/bin/sh\ncase " $* " in *" --version "*) echo "git version 2.45.0" ;; *" cat-file -t "*) echo "commit" ;; esac\nexit 0\n',
    "utf8",
  );
  await chmod(fakeGitPath, 0o755);

  const fakeGitleaks = join(tempDir, "fake-gitleaks");
  await writeFakeGitleaksForPrivateCheck(fakeGitleaks, gitleaksMode);

  const homeDir = join(tempDir, "home");
  await mkdir(homeDir, { recursive: true });
  const privateConfigPath = join(tempDir, "private.toml");
  await writeFile(privateConfigPath, '[[rules]]\nid = "test-private-word"\n', "utf8");

  return {
    ghMarker,
    fakeGitleaks,
    commonParams: {
      files: [
        {
          relPath: "notes.txt",
          locationPrefix: "文件 notes.txt",
          lines: [{ text: "sample", location: "文件 notes.txt 第 1 行" }],
        },
      ],
      updates: [
        { localRef: "refs/heads/main", localSha: NON_ZERO_SHA, remoteRef: "refs/heads/main", remoteSha: ZERO_SHA },
      ],
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/ops-private.git",
      realGitPath: fakeGitPath,
      cwd: tempDir,
      gitEnv: { HOME: homeDir },
      guardEnv: { HOME: homeDir, ORCA_BOARD_REAL_GH: recordedGhPath },
      homeDir,
      gitleaksBin: fakeGitleaks,
      privateConfigPath,
      selfGhScriptPaths: [],
    },
  };
}

it("runPrePushLeakAndQuoteChecks 仅删分支时不调用 gh，也不打印未确认私有仓库提示", async () => {
  const { ghMarker, commonParams } = await setupPrePushCheckFixture("private-leak");
  const failure = await runPrePushLeakAndQuoteChecks({
    ...commonParams,
    updates: [
      { localRef: "(delete)", localSha: ZERO_SHA, remoteRef: "refs/heads/old", remoteSha: NON_ZERO_SHA },
    ],
  });
  expect(failure).toContain("[本机私人词规则]");
  expect(failure).not.toContain("未确认目标是 GitHub 私有仓库");
  await expect(readFile(ghMarker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("runPrePushLeakAndQuoteChecks 在私人词拦下且未确认私有时透出原因，无命中时不刷屏", async () => {
  const { ghMarker, fakeGitleaks, commonParams } = await setupPrePushCheckFixture("private-leak");
  const blockedFailure = await runPrePushLeakAndQuoteChecks(commonParams);
  expect(blockedFailure).toContain("[本机私人词规则]");
  expect(blockedFailure).toContain(
    "未确认目标是 GitHub 私有仓库（gh 退出码 1），已照旧执行私人词检查。",
  );
  expect(await readFile(ghMarker, "utf8")).toContain("called");

  await writeFakeGitleaksForPrivateCheck(fakeGitleaks, "clean");
  const cleanFailure = await runPrePushLeakAndQuoteChecks(commonParams);
  expect(cleanFailure).toBeNull();
});
