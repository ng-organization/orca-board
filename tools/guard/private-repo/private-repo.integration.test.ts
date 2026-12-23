// 真起 gh 进程问可见性，以及问完以后怎么接到推送前的检查；gh、gitleaks 是临时目录里的小脚本。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GITLEAKS_LEAK_EXIT_CODE } from "@orca-board/leak-scan";
import { buildFakePrivateConfigToml, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  createGuardTempDir,
  readGhCalls,
  removeGuardTempDir,
  writeRecordingGh,
} from "../../testing/real-program-guard/guard-workspace.ts";
import { runPrePushLeakAndQuoteChecks } from "../git-push/git-push-exec.ts";
import { checkPrivateGitHubPushTarget, runGhVisibilityCommand } from "./private-repo.ts";

const REMOTE = "git@github.com:acme/ops-private.git";
const PRIVATE_ANSWER = JSON.stringify({
  visibility: "PRIVATE",
  nameWithOwner: "acme/ops-private",
  url: "https://github.com/acme/ops-private",
});
const ZERO_SHA = "0".repeat(40);
const SOME_SHA = "a".repeat(40);

let tempDir: string;
let ghPath: string;

beforeEach(async () => {
  tempDir = await createGuardTempDir("orca-private-repo-int-");
  ghPath = join(tempDir, "gh");
});

afterEach(async () => {
  await removeGuardTempDir(tempDir);
});

it.each([
  { label: "一直不返回", body: "exec sleep 30", timeoutMs: 200, reason: "查询仓库可见性超时（200ms）" },
  { label: "先答私有再以非 0 退出", body: `echo '${PRIVATE_ANSWER}'; exit 3`, reason: "gh 退出码 3" },
  { label: "输出没完没了", body: "exec cat /dev/zero", reason: "gh 输出超过大小上限" },
])("真起 gh 问可见性，$label：不算私有", async ({ body, timeoutMs, reason }) => {
  await writeExecutableScript(ghPath, `#!/bin/sh\n${body}\n`);
  const outcome = await checkPrivateGitHubPushTarget({
    remoteUrl: REMOTE,
    guardEnv: { ORCA_BOARD_REAL_GH: ghPath },
    gitEnv: { PATH: process.env["PATH"] },
    selfGhScriptPaths: [],
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  expect(outcome).toEqual({ isPrivate: false, reason });
});

it("gh 起不来时把原因带出来", async () => {
  const outcome = await runGhVisibilityCommand({
    ghBin: join(tempDir, "missing-gh"),
    args: [],
    cwd: tempDir,
    env: {},
    timeoutMs: 2_000,
  });
  expect(outcome.ok).toBe(false);
  expect(outcome).toHaveProperty("reason", expect.stringMatching(/^无法运行 gh 校验仓库可见性：.*ENOENT/u));
});

const PUSH_MAIN = { localRef: "refs/heads/main", localSha: SOME_SHA, remoteRef: "refs/heads/main", remoteSha: ZERO_SHA };
const DELETE_OLD = { localRef: "(delete)", localSha: ZERO_SHA, remoteRef: "refs/heads/old", remoteSha: SOME_SHA };
type PrePushUpdate = typeof PUSH_MAIN;

interface PrePushRun {
  readonly failure: string | null;
  readonly ghCalls: readonly (readonly string[])[];
  readonly notices: readonly string[];
}

/** git 也是假的（只认得出提交，没有新增内容）；gitleaks 只有带着私人词配置扫时才报一处命中（privateHit），密钥那遍总是干净。 */
async function runChecks(params: {
  readonly gh: { readonly exitCode?: number; readonly stdout?: string };
  readonly privateHit: boolean;
  readonly updates?: readonly PrePushUpdate[];
}): Promise<PrePushRun> {
  const realGitPath = join(tempDir, "git");
  await writeExecutableScript(
    realGitPath,
    '#!/bin/sh\ncase " $* " in *" --version "*) echo "git version 2.45.0" ;; *" cat-file -t "*) echo commit ;; esac\n',
  );
  const ghLog = join(tempDir, "gh.log");
  await writeRecordingGh({ path: ghPath, logPath: ghLog, ...params.gh });
  const hit = JSON.stringify([{ RuleID: "test-private-word", Description: "hit", File: "notes.txt", StartLine: 1 }]);
  const gitleaksBin = join(tempDir, "gitleaks");
  await writeExecutableScript(
    gitleaksBin,
    `#!/bin/sh\ncase " $* " in\n  *" --config "*) echo '${params.privateHit ? hit : "[]"}'; exit ${String(params.privateHit ? GITLEAKS_LEAK_EXIT_CODE : 0)} ;;\nesac\necho '[]'\n`,
  );
  const privateConfigPath = join(tempDir, "private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const homeDir = join(tempDir, "home");
  await mkdir(homeDir);
  const notices: string[] = [];
  const failure = await runPrePushLeakAndQuoteChecks({
    files: [{ relPath: "notes.txt", locationPrefix: "notes", lines: [{ text: "sample", location: "notes 1" }] }],
    updates: params.updates ?? [PUSH_MAIN],
    remoteName: "origin",
    remoteUrl: REMOTE,
    realGitPath,
    cwd: tempDir,
    gitEnv: { HOME: homeDir },
    guardEnv: { HOME: homeDir, ORCA_BOARD_REAL_GH: ghPath },
    homeDir,
    gitleaksBin,
    privateConfigPath,
    selfGhScriptPaths: [],
    writeNotice: (text) => notices.push(text),
  });
  return { failure, ghCalls: await readGhCalls(ghLog), notices };
}

it("只删分支时不问 gh，也不提没确认私有", async () => {
  const run = await runChecks({ gh: { exitCode: 1 }, privateHit: true, updates: [DELETE_OLD] });
  expect(run.failure).toContain("[本机私人词规则]");
  expect(run.failure).not.toContain("未确认目标是 GitHub 私有仓库");
  expect(run.ghCalls).toEqual([]);
});

it("没确认私有时私人词照查：命中就拦并说出原因", async () => {
  const hit = await runChecks({ gh: { exitCode: 1 }, privateHit: true });
  expect(hit.failure).toContain("[本机私人词规则]");
  expect(hit.failure).toContain("未确认目标是 GitHub 私有仓库（gh 退出码 1），已照旧执行私人词检查。");
  expect(hit.ghCalls).toHaveLength(1);
  expect(hit.notices).toEqual([]);
});

it("没确认私有、内容干净时放行", async () => {
  const clean = await runChecks({ gh: { exitCode: 1 }, privateHit: false });
  expect(clean.failure).toBeNull();
  expect(clean.ghCalls).toHaveLength(1);
});

it.each([
  { label: "只推分支", updates: [PUSH_MAIN] },
  { label: "同一次里还删了分支", updates: [DELETE_OLD, PUSH_MAIN] },
])("确认私有时不查私人词，并提示跳过了哪一项（$label）", async ({ updates }) => {
  const run = await runChecks({ gh: { stdout: PRIVATE_ANSWER }, privateHit: true, updates });
  expect(run.failure).toBeNull();
  expect(run.notices.join("")).toContain("已跳过本机私人词检查；默认密钥规则和交办人原话照查");
});
