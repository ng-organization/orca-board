// 标准 6：PR 写不了记录（#1320）。静态读工作流，用偶发测试流水账那套现成夹具推演。
//
// 【给实现的人】.github/workflows/lowest-test-dup.yml
// - 只在推到 main 时触发；顶层 permissions 只有 contents: read，contents: write 只给写记录的那个 job。
// - 检出不留令牌（persist-credentials: false），令牌只作为环境变量 GITHUB_TOKEN 传给写记录的那一步；
//   装依赖带 --frozen-lockfile --ignore-scripts。
// - 不配 concurrency：GitHub 会把排队中的旧运行顶掉，那一次的低数就丢了。同时写由写的时候比对来挡。
// - ci.yml 一个字不改。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  REPO_ROOT, allUsesRefs, checkoutSteps, checkoutTargetsDefaultBranch, jobsThatRun, loadFlakyLedgerWorkflow,
  runScripts,
} from "../../ci-guards/flaky-ledger/flaky-ledger.workflow.integration-helper.ts";
import { checkWorkflows } from "../../workflows/check-workflows.ts";
import { evaluateWorkflowFilePolicies } from "../../workflows/policy.ts";

const WORKFLOWS_DIR = ".github/workflows";
const WORKFLOW_FILE = "lowest-test-dup.yml";
const WORKFLOW_PATH = `${WORKFLOWS_DIR}/${WORKFLOW_FILE}`;
const RECORD_COMMAND = "tools/quality/dup-ceiling/record-lowest-dup.ts";
const TOKEN_RE = /secrets\.GITHUB_TOKEN|github\.token|secrets\[/u;

const load = (): ReturnType<typeof loadFlakyLedgerWorkflow> => loadFlakyLedgerWorkflow(WORKFLOW_PATH);
const mentionsToken = (part: unknown): boolean => TOKEN_RE.test(JSON.stringify(part ?? null));

it("标准 6：只在推到 main 时触发，没有 PR、手工或别的入口；推到 main 时真的会跑", () => {
  const { wf } = load();
  expect(wf.on).toEqual({ push: { branches: ["main"] } });
  const ctx = { github: { event_name: "push", ref: "refs/heads/main", repository: "acme-test/dup-fixture", event: {} } };
  expect(jobsThatRun(wf, ctx)).toEqual(Object.keys(wf.jobs));
  expect(wf["concurrency"]).toBeUndefined();
});

it("标准 6：顶层只读，写权限只有 contents，而且只给写记录的那个 job", () => {
  const { wf } = load();
  expect(wf.permissions).toEqual({ contents: "read" });
  const recordJobs = Object.entries(wf.jobs).filter(([, job]) => JSON.stringify(job.steps ?? []).includes(RECORD_COMMAND));
  expect(recordJobs).toHaveLength(1);
  for (const [id, job] of Object.entries(wf.jobs)) {
    const isRecordJob = id === recordJobs[0]?.[0];
    expect(job.permissions, id).toEqual(isRecordJob ? { contents: "write" } : undefined);
  }
});

it("标准 6：检出主干自己的代码且不留令牌，令牌只传给写记录的那一步，装依赖不跑安装脚本", () => {
  const { wf } = load();
  const checkouts = checkoutSteps(wf);
  expect(checkouts.length).toBeGreaterThan(0);
  for (const step of checkouts) {
    expect(checkoutTargetsDefaultBranch(step)).toBe(true);
    expect(step.with?.["persist-credentials"]).toBe(false);
  }
  const { jobs, ...outside } = wf;
  expect(mentionsToken(outside)).toBe(false);
  for (const { steps = [], ...jobRest } of Object.values(jobs)) {
    expect(mentionsToken(jobRest)).toBe(false);
    for (const step of steps) {
      const writes = step.run?.includes(RECORD_COMMAND) === true;
      expect(mentionsToken(step), JSON.stringify(step)).toBe(writes);
      expect(mentionsToken(step.run), "令牌不许拼进命令行").toBe(false);
    }
  }
  const installs = runScripts(wf).filter((script) => /\bpnpm\s+(?:install|i)\b/u.test(script));
  expect(installs.length).toBeGreaterThan(0);
  for (const script of installs) expect(script).toMatch(/--frozen-lockfile[\s\S]*--ignore-scripts|--ignore-scripts[\s\S]*--frozen-lockfile/u);
});

it("标准 6：别的工作流（包括 ci.yml）都不调写记录的命令", () => {
  const callers = readdirSync(join(REPO_ROOT, WORKFLOWS_DIR))
    .filter((name) => readFileSync(join(REPO_ROOT, WORKFLOWS_DIR, name), "utf8").includes(RECORD_COMMAND));
  expect(callers).toEqual([WORKFLOW_FILE]);
});

it("标准 6：第三方 action 钉死提交号，过仓库自己的工作流检查（含 actionlint）", async () => {
  const { wf, content } = load();
  expect(allUsesRefs(wf).filter((ref) => !/^[^@\s]+@[0-9a-f]{40}$/u.test(ref))).toEqual([]);
  const file = { path: WORKFLOW_PATH, content };
  expect(evaluateWorkflowFilePolicies(file)).toEqual([]);
  expect((await checkWorkflows({ cwd: REPO_ROOT, workflowFiles: [file] })).violations).toEqual([]);
});
