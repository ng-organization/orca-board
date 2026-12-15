import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PR_GUARD_SCRIPT = join(REPO_ROOT, "tools", "check-pr-guard.ts");
const BUG_REGRESSION_SCRIPT = join(REPO_ROOT, "tools", "ci-guards", "bug-regression", "check-bug-regression.ts");
const tempDirs: string[] = [];

const PackageJsonSchema = z.object({
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  stdin?: string,
): Promise<string> {
  const res = await spawnCommand({
    bin: "git",
    args,
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  expect(res.code, `git ${args.join(" ")} 失败：${res.stderr}`).toBe(0);
  return res.stdout.trim();
}

function runNodeScript(
  scriptPath: string,
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return spawnCommand({
    bin: process.execPath,
    args: [scriptPath, ...args],
    cwd: REPO_ROOT,
    env: process.env,
  });
}

function evaluateLocalArgs(
  repoDir: string,
  head: string,
  prBody: string,
  issues: readonly { readonly number: number; readonly labels: readonly string[] }[],
): readonly string[] {
  return [
    "evaluate-local",
    "--cwd",
    repoDir,
    "--base",
    "main",
    "--head",
    head,
    "--pr-body",
    prBody,
    "--issue-labels-json",
    JSON.stringify(issues),
  ];
}

interface FastImportCommitSpec {
  readonly branch: string;
  readonly mark: number;
  readonly from?: string;
  readonly message: string;
  readonly files: readonly (readonly [string, string])[];
}

const POLICY_DEMO_COMMIT_SPECS: readonly FastImportCommitSpec[] = [
  {
    branch: "main",
    mark: 1,
    message: "init main",
    files: [
      ["package.json", `${JSON.stringify({ name: "demo", scripts: { lint: "eslint .", test: "vitest run" } }, null, 2)}\n`],
      ["apps/server/package.json", `${JSON.stringify({ name: "@orca-board/server", private: true }, null, 2)}\n`],
      ["apps/cli/package.json", `${JSON.stringify({ name: "@orca-board/cli", private: true }, null, 2)}\n`],
      ["apps/server/src/index.ts", "export const v = 1;\n"],
      ["eslint.config.ts", "export default [{ strict: true }];\n"],
      ["tools/check-layout.ts", "export const ok = true;\n"],
    ],
  },
  {
    branch: "feat/55-server",
    mark: 2,
    from: ":1",
    message: "server and cli deps",
    files: [
      ["apps/server/src/index.ts", "export const v = 2;\n"],
      [
        "apps/server/package.json",
        `${JSON.stringify({ name: "@orca-board/server", private: true, dependencies: { "@orca-board/contract": "workspace:*", hono: "catalog:" } }, null, 2)}\n`,
      ],
      [
        "apps/cli/package.json",
        `${JSON.stringify({ name: "@orca-board/cli", private: true, dependencies: { zod: "catalog:" } }, null, 2)}\n`,
      ],
    ],
  },
  {
    branch: "main",
    mark: 3,
    from: ":1",
    message: "main advances guards",
    files: [
      ["eslint.config.ts", "export default [{ strict: true, v: 2 }];\n"],
      ["tools/check-layout.ts", "export const ok = 'v2';\n"],
    ],
  },
  {
    branch: "feat/55-weaken",
    mark: 4,
    from: ":2",
    message: "weaken lint and add script",
    files: [
      ["eslint.config.ts", "export default [];\n"],
      [
        "apps/server/package.json",
        `${JSON.stringify({ name: "@orca-board/server", private: true, scripts: { preinstall: "echo hack" }, dependencies: { hono: "catalog:" } }, null, 2)}\n`,
      ],
    ],
  },
];

const BUG_DEMO_COMMIT_SPECS: readonly FastImportCommitSpec[] = [
  {
    branch: "demo-main",
    mark: 1,
    from: "HEAD",
    message: "introduce buggy clampPort",
    files: [["packages/contract/src/demo-bug-repro.ts", "export function clampPort(port: number): number {\n  return port;\n}\n"]],
  },
  {
    branch: "fix/no-test",
    mark: 2,
    from: ":1",
    message: "fix without test",
    files: [["packages/contract/src/demo-bug-repro.ts", "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n"]],
  },
  {
    branch: "fix/weak-test",
    mark: 3,
    from: ":2",
    message: "add weak test that passes on old code",
    files: [["packages/contract/src/demo-bug-repro.test.ts", 'import { expect, it } from "vitest";\nimport { clampPort } from "./demo-bug-repro.ts";\nit("只测正常端口", () => {\n  expect(clampPort(8080)).toBe(8080);\n});\n']],
  },
  {
    branch: "fix/real-test",
    mark: 4,
    from: ":2",
    message: "add real regression test",
    files: [["packages/contract/src/demo-bug-repro.test.ts", 'import { expect, it } from "vitest";\nimport { clampPort } from "./demo-bug-repro.ts";\nit("复现 #999：非正端口必须钳位到 1", () => {\n  expect(clampPort(0)).toBe(1);\n});\n']],
  },
  {
    branch: "fix/helper-bypass",
    mark: 5,
    from: ":2",
    message: "add trivial helper and always-pass test",
    files: [
      ["packages/contract/src/trivial.integration-helper.ts", "export const HELPER_VAL = 2;\n"],
      ["packages/contract/src/trivial-bypass.test.ts", 'import { expect, it } from "vitest";\nimport { HELPER_VAL } from "./trivial.integration-helper.ts";\nit("恒过断言配新建辅助模块", () => {\n  expect(1 + 1).toBe(HELPER_VAL);\n});\n'],
    ],
  },
];

function formatFastImportCommit(spec: FastImportCommitSpec): string {
  const lines = [
    `commit refs/heads/${spec.branch}`,
    `mark :${String(spec.mark)}`,
    "committer Test Bot <test@example.com> 1700000000 +0000",
    `data ${String(Buffer.byteLength(spec.message, "utf8"))}`,
    spec.message,
  ];
  if (spec.from !== undefined) {
    lines.push(`from ${spec.from}`);
  }
  for (const [path, content] of spec.files) {
    lines.push(`M 100644 inline ${path}`, `data ${String(Buffer.byteLength(content, "utf8"))}`, content);
  }
  return `${lines.join("\n")}\n`;
}

async function setupPolicyDemoRepo(): Promise<string> {
  const repoDir = await makeTempDir("orca-ci-guard-demo-");
  await runGit(repoDir, ["init", "-q", "-b", "main"]);
  await runGit(
    repoDir,
    ["fast-import"],
    POLICY_DEMO_COMMIT_SPECS.map(formatFastImportCommit).join(""),
  );
  await runGit(repoDir, ["checkout", "-q", "feat/55-weaken"]);
  return repoDir;
}

/**
 * 在共享只读对象库的临时裸仓里一次 fast-import 建好 5 条演示分支，再复制 3 份独立裸仓，
 * 让 4 条演示分支并发运行时各自独占独立 .git/worktrees，避免共享 .git 时的 worktree 竞态。
 */
async function setupBugDemoRepos(): Promise<readonly [string, string, string, string]> {
  const baseRepo = await makeTempDir("orca-bug-demo-");
  await runGit(REPO_ROOT, ["clone", "--bare", "--shared", REPO_ROOT, baseRepo]);
  await runGit(baseRepo, ["fast-import"], BUG_DEMO_COMMIT_SPECS.map(formatFastImportCommit).join(""));
  const [weakRepo, realRepo, helperBypassRepo] = await Promise.all([
    makeTempDir("orca-bug-demo-weak-"),
    makeTempDir("orca-bug-demo-real-"),
    makeTempDir("orca-bug-demo-helper-"),
  ]);
  await Promise.all([
    cp(baseRepo, weakRepo, { recursive: true }),
    cp(baseRepo, realRepo, { recursive: true }),
    cp(baseRepo, helperBypassRepo, { recursive: true }),
  ]);
  return [baseRepo, weakRepo, realRepo, helperBypassRepo];
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

it("端到端演示：正常后台/命令工具 PR 改代码与子包依赖不被误拦，改松检查被拦，主干配置同步保留合法依赖", async () => {
  const repoDir = await setupPolicyDemoRepo();

  const [normalRes, blockedRes, allowedAdjust] = await Promise.all([
    runNodeScript(
      PR_GUARD_SCRIPT,
      evaluateLocalArgs(repoDir, "feat/55-server", "Closes #55", [
        { number: 55, labels: ["ready-for-agent"] },
      ]),
    ),
    runNodeScript(
      PR_GUARD_SCRIPT,
      evaluateLocalArgs(repoDir, "feat/55-weaken", "Closes #55", [
        { number: 55, labels: ["ready-for-agent"] },
      ]),
    ),
    runNodeScript(
      PR_GUARD_SCRIPT,
      evaluateLocalArgs(repoDir, "feat/55-weaken", "Closes #48", [
        { number: 48, labels: ["check-adjustment"] },
      ]),
    ),
  ]);

  expect(normalRes.code, normalRes.stderr).toBe(0);
  expect(normalRes.stdout).toContain("mode=normal");

  expect(blockedRes.code).toBe(1);
  expect(blockedRes.stderr).toContain("eslint.config.ts");
  expect(blockedRes.stderr).toContain("apps/server/package.json");
  expect(blockedRes.stderr).toContain("check-adjustment");

  expect(allowedAdjust.code, allowedAdjust.stderr).toBe(0);
  expect(allowedAdjust.stdout).toContain("mode=check-adjustment");

  const syncRes = await runNodeScript(PR_GUARD_SCRIPT, [
    "sync-base-config",
    "--cwd",
    repoDir,
    "--base",
    "main",
  ]);
  expect(syncRes.code, syncRes.stderr).toBe(0);
  expect(await readFile(join(repoDir, "eslint.config.ts"), "utf8")).toContain("v: 2");
  const syncedServerPkg = parseJson(
    await readFile(join(repoDir, "apps/server/package.json"), "utf8"),
    PackageJsonSchema,
  );
  expect(syncedServerPkg.scripts).toBeUndefined();
  expect(syncedServerPkg.dependencies).toEqual({ hono: "catalog:" });
});

it("端到端演示：修 bug 的测试缺测试或在旧代码上没失败时被拦，旧代码上真实失败时通过并输出验收明细", async () => {
  const [noTestRepo, weakRepo, realRepo, helperBypassRepo] = await setupBugDemoRepos();

  const [noTestRes, weakRes, realRes, helperBypassRes] = await Promise.all([
    runNodeScript(BUG_REGRESSION_SCRIPT, ["--cwd", noTestRepo, "--base", "demo-main", "--head", "fix/no-test"]),
    runNodeScript(BUG_REGRESSION_SCRIPT, ["--cwd", weakRepo, "--base", "demo-main", "--head", "fix/weak-test"]),
    runNodeScript(BUG_REGRESSION_SCRIPT, ["--cwd", realRepo, "--base", "demo-main", "--head", "fix/real-test"]),
    runNodeScript(BUG_REGRESSION_SCRIPT, ["--cwd", helperBypassRepo, "--base", "demo-main", "--head", "fix/helper-bypass"]),
  ]);

  expect(noTestRes.code).toBe(1);
  expect(noTestRes.stderr).toContain("未新增或修改任何测试文件");

  expect(weakRes.code).toBe(1);
  expect(weakRes.stderr).toContain("在合并基准的旧代码上全部通过，未能复现 bug");

  expect(realRes.code, realRes.stderr).toBe(0);
  expect(realRes.stdout).toContain("复现 #999：非正端口必须钳位到 1");
  expect(realRes.stdout).toContain("AssertionError");

  expect(helperBypassRes.code).toBe(1);
  expect(helperBypassRes.stderr).toContain("在合并基准的旧代码上全部通过，未能复现 bug");
});
