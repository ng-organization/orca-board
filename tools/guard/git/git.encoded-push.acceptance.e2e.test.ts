// 真入口：git 替身的 git push、仓库自带的 .githooks/pre-push、CI 的扫描命令。每个入口挑几条代表的。
//
// 看得到的结果：退出码、远端有没有多出这次推的东西、提示点没点到是哪个对象、有没有带出内容。
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import { plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { createHooksTestFixture, prepareWorkflowScan, type HooksTestFixture } from "../scan/hooks-test-fixture.ts";
import {
  CLEAN_PERSON,
  CLEAN_TEXT,
  PRIVATE_KIND,
  QUOTE_KIND,
  SECRET_KIND,
  appendChinesePrivateRule,
  echoedParts,
  gbk,
  gitIn,
  turnOffMaintenance,
  utf8,
  writeCommit,
  writeTag,
  type CommitSpec,
  type ObjectRepo,
  type TagSpec,
} from "./git-encoded-test-fixture.ts";

const SECRETS_WORKFLOW = resolve(import.meta.dirname, "../../../.github/workflows/secrets.yml");

interface EntryOutcome {
  readonly exitedZero: boolean;
  readonly namesObject: boolean;
  readonly echoed: readonly string[];
}

const BLOCKED: EntryOutcome = { exitedZero: false, namesObject: true, echoed: [] };

let shim: GitPushFixture;
let hooks: HooksTestFixture;
let shimEnv: Record<string, string | undefined>;
let shimRepo: ObjectRepo;
let hooksRepo: ObjectRepo;

function addPrivateRule(env: Readonly<Record<string, string | undefined>>): void {
  const configPath = env["ORCA_BOARD_PRIVATE_GITLEAKS"];
  if (configPath === undefined) throw new Error("夹具没给私人词配置");
  appendChinesePrivateRule(configPath);
}

beforeEach(async () => {
  [shim, hooks] = await Promise.all([createGitPushFixture(), createHooksTestFixture()]);
  const homeDir = shim.baseEnv["HOME"];
  if (homeDir === undefined) throw new Error("git 推送夹具没给 HOME");
  shimEnv = { ...shim.baseEnv, ...plantOwnerQuoteHome({ tempDir: shim.tempDir, homeDir }).env };
  shimRepo = { gitBin: shim.realGitPath, dir: shim.localRepo, env: shim.baseEnv };
  hooksRepo = { gitBin: hooks.realGitPath, dir: hooks.repoDir, env: hooks.baseEnv };
  for (const repo of [shimRepo, hooksRepo]) turnOffMaintenance(repo);
  addPrivateRule(shim.baseEnv);
  addPrivateRule(hooks.baseEnv);
});

afterEach(async () => {
  await Promise.all([shim.cleanup(), hooks.cleanup()]);
});

type RunResult = Awaited<ReturnType<typeof spawnCommand>>;

function outcome(res: RunResult, sha: string, content: string): EntryOutcome {
  const text = `${res.stderr}\n${res.stdout}`;
  return { exitedZero: res.code === 0, namesObject: text.includes(sha.slice(0, 7)), echoed: echoedParts(text, content) };
}

interface CommitCase {
  readonly label: string;
  readonly logOutput?: string;
  readonly content: string;
  readonly spec: CommitSpec;
}

function applyLogOutput(repo: ObjectRepo, logOutput: string | undefined): void {
  if (logOutput !== undefined) gitIn(repo, ["config", "i18n.logOutputEncoding", logOutput]);
}

const SECRET_UTF16: CommitCase = {
  label: "logOutputEncoding=UTF-16LE，说明里有密钥",
  logOutput: "UTF-16LE",
  content: SECRET_KIND.text,
  spec: { message: `${CLEAN_TEXT}\n\n${SECRET_KIND.text}` },
};
const PRIVATE_GBK: CommitCase = {
  label: "自带 GBK 标记、logOutputEncoding=GBK，说明里有私人词",
  logOutput: "GBK",
  content: PRIVATE_KIND.text,
  spec: { message: `${CLEAN_TEXT}\n\n${PRIVATE_KIND.text}`, marker: "GBK", encode: gbk },
};
const QUOTE_GBK: CommitCase = {
  label: "logOutputEncoding=GBK，说明里有原话",
  logOutput: "GBK",
  content: QUOTE_KIND.text,
  spec: { message: `${CLEAN_TEXT}\n\n${QUOTE_KIND.text}` },
};
const QUOTE_AUTHOR: CommitCase = {
  label: "作者名里有原话",
  content: QUOTE_KIND.text,
  spec: { author: { ...CLEAN_PERSON, name: QUOTE_KIND.text } },
};
const UNKNOWN_MARKER: CommitCase = {
  label: "编码名认不得，内容干净",
  content: CLEAN_TEXT,
  spec: { marker: "x-no-such-charset", encode: utf8 },
};

function pushByShim(ref: string): Promise<RunResult> {
  return spawnCommand({ bin: shim.shimGit, args: ["push", "origin", ref], cwd: shim.localRepo, env: shimEnv });
}

it.each([QUOTE_GBK, SECRET_UTF16, PRIVATE_GBK, QUOTE_AUTHOR, UNKNOWN_MARKER])(
  "标准 1–4：经 git 替身推，$label：被拦，远端没变，提示不带内容",
  async ({ logOutput, content, spec }) => {
    applyLogOutput(shimRepo, logOutput);
    const before = await shim.remoteRef();
    const sha = writeCommit(shimRepo, spec);
    gitIn(shimRepo, ["update-ref", "refs/heads/main", sha]);
    const res = await pushByShim("main");
    expect({ ...outcome(res, sha, content), remote: await shim.remoteRef() }, res.stderr).toEqual({ ...BLOCKED, remote: before });
  },
);

const TAG_CASES: readonly { readonly label: string; readonly content: string; readonly spec: TagSpec }[] = [
  { label: "带 GBK 标记，说明里有私人词", content: PRIVATE_KIND.text, spec: { message: PRIVATE_KIND.text, marker: "GBK", encode: gbk } },
  { label: "打标签的人名字里有原话", content: QUOTE_KIND.text, spec: { tagger: { ...CLEAN_PERSON, name: QUOTE_KIND.text } } },
];

it.each(TAG_CASES)("标准 5：经 git 替身推附注标签，$label：被拦，远端没有这个标签", async ({ content, spec }) => {
  const sha = writeTag(shimRepo, spec);
  gitIn(shimRepo, ["update-ref", "refs/tags/v1.0.0", sha]);
  const res = await pushByShim("refs/tags/v1.0.0");
  const landed = gitIn({ ...shimRepo, dir: shim.remoteRepo }, ["for-each-ref", "refs/tags"]);
  expect({ ...outcome(res, sha, content), landed }, res.stderr).toEqual({ ...BLOCKED, landed: "" });
});

it("标准 7：GBK 标记的干净提交和干净附注标签，仓库又设了 logOutputEncoding=GBK，经 git 替身照常推上去", async () => {
  applyLogOutput(shimRepo, "GBK");
  const sha = writeCommit(shimRepo, { author: { ...CLEAN_PERSON, name: "编造甲" }, marker: "GBK", encode: gbk });
  gitIn(shimRepo, ["update-ref", "refs/heads/main", sha]);
  gitIn(shimRepo, ["update-ref", "refs/tags/v1.0.0", writeTag(shimRepo, { marker: "GBK", encode: gbk })]);
  const main = await pushByShim("main");
  const tag = await pushByShim("refs/tags/v1.0.0");
  expect({ main: main.code, tag: tag.code, remote: await shim.remoteRef() }, `${main.stderr}\n${tag.stderr}`).toEqual({ main: 0, tag: 0, remote: sha });
});

it.each([SECRET_UTF16, PRIVATE_GBK, UNKNOWN_MARKER])("标准 1–3：仓库自带的 .githooks/pre-push，$label：被拦，提示不带内容", async ({ logOutput, content, spec }) => {
  applyLogOutput(hooksRepo, logOutput);
  const oldSha = gitIn(hooksRepo, ["rev-parse", "HEAD"]);
  const newSha = writeCommit(hooksRepo, spec);
  const res = await hooks.runPrePush({ url: await hooks.pushUrlOf("origin"), newSha, oldSha });
  expect(outcome(res, newSha, content), res.stderr).toEqual(BLOCKED);
});

it.each([SECRET_UTF16, UNKNOWN_MARKER])("标准 6：CI 的扫描命令，$label：被拦，提示不带内容", async ({ logOutput, content, spec }) => {
  applyLogOutput(hooksRepo, logOutput);
  const sha = writeCommit(hooksRepo, spec);
  gitIn(hooksRepo, ["update-ref", "refs/heads/main", sha]);
  const workflow = await readFile(SECRETS_WORKFLOW, "utf8");
  const command = /-\s*name:\s*Scan all commits[\s\S]*?^\s*run:\s*'(.+)'$/mu.exec(workflow)?.[1];
  if (command === undefined) throw new Error("secrets.yml 里找不到 Scan all commits 的 run 命令");
  const runScan = await prepareWorkflowScan(hooks, command);
  const res = await runScan();
  expect(outcome(res, sha, content), res.stderr).toEqual(BLOCKED);
});
