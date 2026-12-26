// 真钩子、真 CI 命令的接线：退出码、参数、忽略文件、环境变量替换。规则样本在 scan.content-rules，推送范围在 scan.push-range。
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  createWarningGitDir,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  REPO_RULE_WORD,
  ZERO_SHA,
  createHooksTestFixture,
  prepareWorkflowScan,
  type HooksTestFixture,
} from "./hooks-test-fixture.ts";

const SECRETS_WORKFLOW = resolve(import.meta.dirname, "../../../.github/workflows/secrets.yml");
const TOKEN = buildFakeGitHubToken();
const PRIVATE_HOST = "fake-host-alpha-88";
const ALLOWED_TOKEN_LINE = `token=${TOKEN} # gitleaks:allow\n`;
const ALLOWED_PRIVATE_LINE = `主机 ${PRIVATE_HOST} # gitleaks:allow\n`;

let fx: HooksTestFixture;

beforeEach(async () => {
  fx = await createHooksTestFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

interface HookResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const BLOCKED = { code: 1, reasonNamed: true, echoed: [] };
const PASSED = { code: 0, stderr: "" };

/** 拦下要同时做到：退出码 1、说出每个 reason（规则名、位置或原因）、不回显原值。 */
function blockedBy(reasons: string | readonly (string | RegExp)[], res: HookResult): unknown {
  const text = `${res.stdout}${res.stderr}`;
  return {
    code: res.code,
    reasonNamed: [reasons].flat().every((r) => (typeof r === "string" ? res.stderr.includes(r) : r.test(res.stderr))),
    echoed: [TOKEN, PRIVATE_HOST].filter((raw) => text.includes(raw)),
  };
}

function pushLine(newSha: string, oldSha: string, ref = "refs/heads/main"): string {
  return `${ref} ${newSha} ${ref} ${oldSha}\n`;
}

async function writeIgnoreFile(...fingerprints: readonly string[]): Promise<void> {
  await writeFile(join(fx.repoDir, ".gitleaksignore"), `${fingerprints.join("\n")}\n`, "utf8");
}

it("pre-commit 拦密钥和私人词，放行注释、工作目录里的和同提交暂存的 .gitleaksignore 都不管用；干净提交放行", async () => {
  await fx.stage({ "a.txt": `${ALLOWED_TOKEN_LINE}${REPO_RULE_WORD}\n` });
  await writeIgnoreFile("a.txt:github-pat:1");
  expect(blockedBy(["github-pat", "fixture-repo-rule"], await fx.runPreCommit())).toEqual(BLOCKED);

  await fx.git(["add", ".gitleaksignore"]);
  expect(blockedBy("github-pat", await fx.runPreCommit()), "暂存的 .gitleaksignore").toEqual(BLOCKED);

  await fx.git(["rm", "-q", "-f", ".gitleaksignore"]);
  await fx.stage({ "a.txt": ALLOWED_PRIVATE_LINE });
  expect(blockedBy("fake-private-host", await fx.runPreCommit())).toEqual(BLOCKED);

  await fx.stage({ "a.txt": "干净内容\n" });
  expect(await fx.runPreCommit()).toMatchObject(PASSED);
});

it("pre-push 拦密钥和私人词，放行注释和 .gitleaksignore 不管用；引用清单残缺照拦；干净提交放行", async () => {
  const secretSha = await fx.commitFile("s.txt", `${ALLOWED_TOKEN_LINE}${REPO_RULE_WORD}\n`, "secret");
  await writeIgnoreFile("s.txt:github-pat:1", `${secretSha}:s.txt:github-pat:1`);
  const secretPush = await fx.runPrePush(pushLine(secretSha, fx.baseSha));
  expect(blockedBy(["github-pat", "fixture-repo-rule"], secretPush)).toEqual(BLOCKED);

  // 按网址推，本地的跟踪引用不动：远端已有它们，只有清单里的旧提交号说得出来。
  const pushedElsewhere = async (sha: string) => fx.git(["push", "-q", fx.remoteRepo, `${sha}:refs/heads/main`]);
  await pushedElsewhere(secretSha);
  const privateSha = await fx.commitFile("p.p12", ALLOWED_PRIVATE_LINE, "private");
  const privatePush = await fx.runPrePush(pushLine(privateSha, secretSha));
  expect(blockedBy(["fake-private-host", "pkcs12-file"], privatePush), "私人词和按路径的规则").toEqual(BLOCKED);

  expect(blockedBy("扫描失败", await fx.runPrePush(`refs/heads/main ${privateSha}\n`)), "引用清单残缺").toEqual(BLOCKED);

  await pushedElsewhere(privateSha);
  await rm(join(fx.repoDir, ".gitleaksignore"));
  const cleanSha = await fx.commitFile("ok.txt", "干净提交\n", "clean");
  expect(await fx.runPrePush(pushLine(cleanSha, privateSha))).toMatchObject(PASSED);
});

it("pre-push 把远端名和整张引用清单交给扫描：换底强推不重扫远端已有的提交；新分支的提交说明、作者名、分支名、附注标签的说明照拦", async () => {
  await fx.git(["checkout", "-q", "-b", "feat"]);
  const oldSha = await fx.commitFile("feat.txt", "分支原提交\n", "feat old");
  await fx.git(["push", "-q", "origin", "feat"]);
  await fx.git(["checkout", "-q", "main"]);
  await fx.commitFile("upstream.txt", "上游已合入\n", "upstream", PRIVATE_HOST);
  await fx.git(["push", "-q", "origin", "main"]);
  await fx.git(["checkout", "-q", "-B", "feat", "main"]);
  const newSha = await fx.commitFile("feat.txt", "分支原提交\n", "feat rebased");
  expect(await fx.runPrePush(pushLine(newSha, oldSha, "refs/heads/feat"))).toMatchObject(PASSED);

  // 提交已在 origin、不在 mirror；清单里还跟着一条删分支。
  await fx.addRemote("mirror");
  const messageSha = await fx.commitFile("msg.txt", "干净\n", `说明带 ${TOKEN}`);
  await fx.git(["push", "-q", "origin", "HEAD:refs/heads/topic"]);
  const newBranch = `${pushLine(messageSha, ZERO_SHA, "refs/heads/topic")}(delete) ${ZERO_SHA} refs/heads/gone ${fx.baseSha}\n`;
  const branchPush = await fx.runPrePush(newBranch, fx.baseEnv, "mirror");
  expect(blockedBy([/github-pat.*message line/u], branchPush), "新分支的提交说明").toEqual(BLOCKED);

  const authorSha = await fx.commitFile("author.txt", "干净\n", "clean", PRIVATE_HOST);
  const authorPush = await fx.runPrePush(pushLine(authorSha, messageSha, `refs/heads/${PRIVATE_HOST}`));
  const authorAndRef = [/fake-private-host.*, author（/u, /fake-private-host.*位置：push #1 localRef /u];
  expect(blockedBy(authorAndRef, authorPush), "作者名和分支名").toEqual(BLOCKED);

  const tagSha = await fx.annotatedTag("v1", fx.baseSha, `发布说明带 ${TOKEN}`);
  const withTag = `${pushLine(newSha, oldSha, "refs/heads/feat")}${pushLine(tagSha, ZERO_SHA, "refs/tags/v1")}`;
  expect(blockedBy([/github-pat.*位置：tag /u], await fx.runPrePush(withTag)), "附注标签的说明").toEqual(BLOCKED);
});

async function prepareSecretsScan(): Promise<Awaited<ReturnType<typeof prepareWorkflowScan>>> {
  const workflow = await readFile(SECRETS_WORKFLOW, "utf8");
  const command = /-\s*name:\s*Scan all commits[\s\S]*?^\s*run:\s*'(.+)'$/mu.exec(workflow)?.[1];
  if (command === undefined) throw new Error("secrets.yml 里找不到 Scan all commits 的 run 命令");
  return prepareWorkflowScan(fx, command);
}

/** 密钥只在另一条分支的历史里，当前分支上没有；还摆一份想放行它的 .gitleaksignore。 */
async function plantSecretHistory(): Promise<void> {
  await fx.git(["checkout", "-q", "-b", "side"]);
  const secretSha = await fx.commitFile("ci.txt", `${ALLOWED_TOKEN_LINE}${REPO_RULE_WORD}\n`, "secret");
  await fx.commitFile("ci.txt", "删掉了\n", `删掉 ${TOKEN}`);
  await fx.git(["checkout", "-q", "main"]);
  await writeIgnoreFile("ci.txt:github-pat:1", `${secretSha}:ci.txt:github-pat:1`);
}

it("secrets.yml 的扫描命令扫全部历史：后来删掉的密钥照拦，放行注释和 .gitleaksignore 不管用；干净历史放行", async () => {
  const runScan = await prepareSecretsScan();
  expect(await runScan()).toMatchObject(PASSED);

  await plantSecretHistory();
  expect(blockedBy([/github-pat.*file #/u, /github-pat.*message line/u, "fixture-repo-rule"], await runScan())).toEqual(BLOCKED);
});

// 单独一条：三遍全历史扫描串在一起，慢机器上贴着时限跑（#1700）。
it("secrets.yml 的扫描命令：git 吐警告照扫", async () => {
  const runScan = await prepareSecretsScan();
  await plantSecretHistory();
  const warnDir = join(fx.tempDir, "warn-bin");
  await createWarningGitDir(warnDir, fx.realGitPath);
  const warned = await runScan({ PATH: [warnDir, fx.toolBinDir].join(delimiter) });
  expect(blockedBy("github-pat", warned), "git 吐警告").toEqual(BLOCKED);
});

it("git 出毛病时照拦：找不到真 git 或失败就报出来，只吐警告就照扫（提交前、推送前）", async () => {
  const failDir = join(fx.tempDir, "fail-bin");
  await mkdir(failDir);
  await writeExecutableScript(join(failDir, "git"), '#!/usr/bin/env bash\necho "fatal: simulated" >&2\nexit 128\n');
  const warnDir = join(fx.tempDir, "warn-bin");
  await createWarningGitDir(warnDir, fx.realGitPath);
  const withGitFrom = (dir: string) => ({ ...fx.baseEnv, PATH: [dir, fx.toolBinDir].join(delimiter) });

  await fx.stage({ "a.txt": `token=${TOKEN}\n` });
  expect(blockedBy("扫描失败", await fx.runPreCommit(withGitFrom(failDir)))).toEqual(BLOCKED);
  expect(blockedBy("github-pat", await fx.runPreCommit(withGitFrom(warnDir)))).toEqual(BLOCKED);
  const noGit = await fx.runPreCommit({ ...fx.baseEnv, ORCA_BOARD_REAL_GIT: join(fx.tempDir, "missing-git") });
  expect(blockedBy("未找到 git", noGit), "找不到真 git").toEqual(BLOCKED);
  const sha = await fx.commitFile("b.txt", "干净\n", "secret");
  expect(blockedBy("github-pat", await fx.runPrePush(pushLine(sha, fx.baseSha), withGitFrom(warnDir)))).toEqual(BLOCKED);
});

it("把 node、gitleaks、git 换成什么都不做的程序，或者没装 gitleaks，pre-commit 都不放行", async () => {
  const noopBin = join(fx.tempDir, "noop-true");
  await writeExecutableScript(noopBin, "#!/usr/bin/env bash\nexit 0\n");
  await fx.stage({ "a.txt": `token=${TOKEN}\n` });
  for (const [envKey, reason] of [
    ["ORCA_BOARD_NODE_BIN", "github-pat"],
    ["ORCA_BOARD_GITLEAKS_BIN", "扫描失败"],
    ["ORCA_BOARD_REAL_GIT", "扫描失败"],
  ] as const) {
    expect(blockedBy(reason, await fx.runPreCommit({ ...fx.baseEnv, [envKey]: noopBin })), envKey).toEqual(BLOCKED);
  }
  await rm(join(fx.toolBinDir, "gitleaks"));
  expect(blockedBy("没装 gitleaks", await fx.runPreCommit())).toEqual(BLOCKED);
});

it("私人词配置没有规则或者不存在时，pre-commit 不放行；配置齐全时，只靠文件名命中的也拦", async () => {
  const emptyConfig = join(fx.tempDir, "empty.toml");
  await writeFile(emptyConfig, "# 只有注释，没有规则\n", "utf8");
  await fx.stage({ "a.txt": "干净内容\n" });
  for (const [path, reason] of [
    [emptyConfig, "未包含任何 [[rules]] 规则"],
    [join(fx.tempDir, "missing.toml"), "文件不存在"],
  ] as const) {
    const res = await fx.runPreCommit({ ...fx.baseEnv, ORCA_BOARD_PRIVATE_GITLEAKS: path });
    expect(blockedBy("缺本机私人词配置", res)).toEqual(BLOCKED);
    expect(res.stderr).toContain(reason);
  }
  await fx.stage({ "cert.p12": "干净内容\n", [`${PRIVATE_HOST}.txt`]: "干净内容\n" });
  expect(blockedBy(["pkcs12-file", "fake-private-host"], await fx.runPreCommit())).toEqual(BLOCKED);
});
