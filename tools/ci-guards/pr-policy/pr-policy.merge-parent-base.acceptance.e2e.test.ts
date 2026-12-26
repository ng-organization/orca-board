// #353（属于 #341）验收预写：CI 守卫在 GitHub 式试合并提交上还原受保护文件时，基准跟着检出的树走，不再清掉主干新加的受保护文件。
// 照 .github/workflows/ci.yml 里两步的接法跑 tools/check-pr-guard.ts：先 evaluate-local（离线参数，PR 记下的基准给 A、头给 PR 头），
// 从 GITHUB_OUTPUT 读出 base_sha，再 sync-base-config --base <base_sha>。只看外面看得到的：退出码、输出、GITHUB_OUTPUT、同步后工作区的文件。
// 情形 S：主干 A 有受保护文件（含 tools/ 下的）；PR 头 H 从 A 分出、只改一个普通文件；主干前进到 B（新增 tools/ 下一个测试、改 A 里已有的一个受保护文件）；
// 工作区检出试合并提交 M（第一个父提交 B、第二个父提交 H）。
// 标准 4、5 不写测试（看 CI 和 PR 正文）。标准 2、3 用现在的代码就过：2 守的是改完不放松，3 守的是检出的不是本 PR 头的试合并提交时跟现在一样。
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isProtectedPath } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PR_GUARD_SCRIPT = join(REPO_ROOT, "tools", "check-pr-guard.ts");
const PR_BODY = "Closes #77";
const ISSUE_LABELS_JSON = JSON.stringify([{ number: 77, labels: ["ready-for-agent"] }]);

/** 主干 A 的文件：受保护的根 package.json、CI 配置、ESLint 配置、tools/ 下的脚本，外加一个普通源码文件。 */
const MAIN_A_FILES: ReadonlyArray<readonly [string, string]> = [
  ["package.json", `${JSON.stringify({ name: "demo", private: true, scripts: { test: "vitest run" } }, null, 2)}\n`],
  [".github/workflows/ci.yml", "name: ci\non: [push]\n"],
  ["eslint.config.ts", "export default [{ strict: true }];\n"],
  ["tools/check-layout.ts", "export const layoutRules = 1;\n"],
  ["apps/server/src/index.ts", "export const v = 1;\n"],
];
const PR_NORMAL_CHANGE = ["apps/server/src/index.ts", "export const v = 2;\n"] as const;
const PR_LATER_NORMAL_CHANGE = ["apps/server/src/index.ts", "export const v = 3;\n"] as const;
const MAIN_B_NEW_PROTECTED = [
  "tools/ci-guards/new-guard.test.ts",
  'import { expect, it } from "vitest";\nit("主干后来新加的守卫测试", () => {\n  expect(1).toBe(1);\n});\n',
] as const;
const MAIN_B_CHANGED_PROTECTED = ["tools/check-layout.ts", "export const layoutRules = 2;\n"] as const;
const PR_CHANGED_PROTECTED = ["eslint.config.ts", "export default [];\n"] as const;
const PR_NEW_PROTECTED = ["tools/bypass-guard.ts", "export const bypass = true;\n"] as const;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 跑 git，返回原样的 stdout（不裁空白，读文件内容时要逐字比）。 */
async function git(cwd: string, args: readonly string[]): Promise<string> {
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
  });
  expect(res.code, `git ${args.join(" ")} 失败：${res.stderr}`).toBe(0);
  return res.stdout;
}

async function revParse(cwd: string, rev: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", `${rev}^{commit}`])).trim();
}

async function writeRepoFiles(repoDir: string, files: ReadonlyArray<readonly [string, string]>): Promise<void> {
  for (const [relPath, content] of files) {
    const fullPath = join(repoDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, "utf8");
  }
}

async function commitFiles(
  repoDir: string,
  files: ReadonlyArray<readonly [string, string]>,
  message: string,
): Promise<string> {
  await writeRepoFiles(repoDir, files);
  await git(repoDir, ["add", "-A"]);
  await git(repoDir, ["commit", "-q", "-m", message]);
  return revParse(repoDir, "HEAD");
}

/** GitHub 式试合并提交：从 firstParent 分离检出，--no-ff 合进 secondParent，第一个父提交是 firstParent、第二个是 secondParent。 */
async function checkoutTrialMerge(repoDir: string, firstParent: string, secondParent: string): Promise<string> {
  await git(repoDir, ["checkout", "-q", "--detach", firstParent]);
  await git(repoDir, ["merge", "-q", "--no-ff", "-m", `Merge ${secondParent} into ${firstParent}`, secondParent]);
  const merge = await revParse(repoDir, "HEAD");
  expect(await revParse(repoDir, `${merge}^1`)).toBe(firstParent);
  expect(await revParse(repoDir, `${merge}^2`)).toBe(secondParent);
  return merge;
}

interface ScenarioS {
  readonly repoDir: string;
  /** 主干 A，也是 PR 记下的基准。 */
  readonly a: string;
  /** PR 头。 */
  readonly h: string;
  /** 主干前进后的 B。 */
  readonly b: string;
}

/**
 * 搭情形 S（还没检出试合并提交）：主干 A → PR 分支从 A 分出、提交 H → 主干前进到 B。
 * prAlsoTouchesProtected 为真时，H 另外改了 A 里已有的一个受保护文件、还新增了一个受保护文件（标准 2）。
 */
async function buildScenarioS(options: { readonly prAlsoTouchesProtected: boolean }): Promise<ScenarioS> {
  const repoDir = await makeTempDir("orca-353-scenario-s-");
  await git(repoDir, ["init", "-q", "-b", "main"]);
  await git(repoDir, ["config", "maintenance.auto", "false"]);
  await git(repoDir, ["config", "gc.auto", "0"]);
  const a = await commitFiles(repoDir, MAIN_A_FILES, "A: main with protected files");

  await git(repoDir, ["checkout", "-q", "-b", "pr"]);
  const prFiles: Array<readonly [string, string]> = [PR_NORMAL_CHANGE];
  if (options.prAlsoTouchesProtected) {
    prFiles.push(PR_CHANGED_PROTECTED, PR_NEW_PROTECTED);
  }
  const h = await commitFiles(repoDir, prFiles, "H: PR head");

  await git(repoDir, ["checkout", "-q", "main"]);
  const b = await commitFiles(repoDir, [MAIN_B_NEW_PROTECTED, MAIN_B_CHANGED_PROTECTED], "B: main adds and changes protected files");
  return { repoDir, a, h, b };
}

/** 解析 GITHUB_OUTPUT 文件（key=value 与 key<<分隔符 两种写法；同名取最后一次）。 */
function parseGitHubOutput(raw: string): ReadonlyMap<string, string> {
  const outputs = new Map<string, string>();
  const lines = raw.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const heredoc = /^([^=<]+)<<(.+)$/u.exec(line);
    if (heredoc !== null) {
      const [, key = "", delimiter = ""] = heredoc;
      const body: string[] = [];
      for (idx += 1; idx < lines.length && lines[idx] !== delimiter; idx += 1) {
        body.push(lines[idx] ?? "");
      }
      outputs.set(key, body.join("\n"));
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx > 0) {
      outputs.set(line.slice(0, eqIdx), line.slice(eqIdx + 1));
    }
  }
  return outputs;
}

interface GuardRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: ReadonlyMap<string, string>;
}

/** 像 CI 的一步那样跑 check-pr-guard.ts：在被测仓库里跑，带 CI 环境变量，GITHUB_OUTPUT 指到这一步自己的临时文件。 */
async function runGuardStep(repoDir: string, args: readonly string[]): Promise<GuardRun> {
  const outputDir = await makeTempDir("orca-353-github-output-");
  const outputPath = join(outputDir, "github_output");
  await writeFile(outputPath, "", "utf8");
  const res = await spawnCommand({
    bin: process.execPath,
    args: [PR_GUARD_SCRIPT, ...args],
    cwd: repoDir,
    env: { ...process.env, CI: "true", GITHUB_ACTIONS: "true", GITHUB_OUTPUT: outputPath },
  });
  return { ...res, outputs: parseGitHubOutput(await readFile(outputPath, "utf8")) };
}

function evaluateLocal(repoDir: string, base: string, head: string): Promise<GuardRun> {
  return runGuardStep(repoDir, [
    "evaluate-local",
    "--cwd",
    repoDir,
    "--pr-body",
    PR_BODY,
    "--issue-labels-json",
    ISSUE_LABELS_JSON,
    "--base",
    base,
    "--head",
    head,
  ]);
}

function requireBaseSha(evaluation: GuardRun): string {
  const baseSha = evaluation.outputs.get("base_sha");
  expect(baseSha, `evaluate-local 没往 GITHUB_OUTPUT 写 base_sha。stdout：${evaluation.stdout}\nstderr：${evaluation.stderr}`).toBeDefined();
  return baseSha ?? "";
}

function syncBaseConfig(repoDir: string, baseSha: string): Promise<GuardRun> {
  return runGuardStep(repoDir, ["sync-base-config", "--cwd", repoDir, "--base", baseSha]);
}

/** 工作区（磁盘上，不含 .git）里的受保护文件：路径 → 内容。 */
async function protectedFilesInWorkTree(repoDir: string): Promise<Record<string, string>> {
  const entries = await readdir(repoDir, { recursive: true, withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const relPath = relative(repoDir, join(entry.parentPath, entry.name)).split("\\").join("/");
    if (relPath === ".git" || relPath.startsWith(".git/") || !isProtectedPath(relPath)) continue;
    files[relPath] = await readFile(join(repoDir, relPath), "utf8");
  }
  return files;
}

/** 某个提交里的受保护文件：路径 → 内容。 */
async function protectedFilesAtCommit(repoDir: string, commit: string): Promise<Record<string, string>> {
  const listing = await git(repoDir, ["ls-tree", "-r", "--name-only", "-z", commit]);
  const files: Record<string, string> = {};
  for (const relPath of listing.split("\0").filter((p) => p.length > 0 && isProtectedPath(p))) {
    files[relPath] = await git(repoDir, ["cat-file", "-p", `${commit}:${relPath}`]);
  }
  return files;
}

it("#353 标准 1：情形 S 下照 ci.yml 接法先跑 evaluate-local 再用它写出的 base_sha 跑 sync-base-config，工作区受保护文件跟主干 B 完全一样，日志「清理多余受保护文件 0 个」", async () => {
  const s = await buildScenarioS({ prAlsoTouchesProtected: false });
  await checkoutTrialMerge(s.repoDir, s.b, s.h);

  const evaluation = await evaluateLocal(s.repoDir, s.a, s.h);
  expect(evaluation.code, evaluation.stderr).toBe(0);
  expect(evaluation.outputs.get("mode"), "ci.yml 只在 mode == normal 时跑同步那一步").toBe("normal");

  const sync = await syncBaseConfig(s.repoDir, requireBaseSha(evaluation));
  expect(sync.code, sync.stderr).toBe(0);

  const workTree = await protectedFilesInWorkTree(s.repoDir);
  const [newPath, newContent] = MAIN_B_NEW_PROTECTED;
  const [changedPath, changedContent] = MAIN_B_CHANGED_PROTECTED;
  expect(workTree[newPath], `主干 B 新加的受保护文件 ${newPath} 被清掉了。同步输出：${sync.stdout}`).toBe(newContent);
  expect(workTree[changedPath], `${changedPath} 应是主干 B 改过的版本`).toBe(changedContent);
  expect(workTree).toEqual(await protectedFilesAtCommit(s.repoDir, s.b));
  expect(sync.stdout).toContain("清理多余受保护文件 0 个");
});

it("#353 标准 2：情形 S 但 PR 头另外改了已有受保护文件、新增了受保护文件——evaluate-local 非 0 退出并报出这两个路径，同步后改过的回到 B 的版本、新增的被清掉", async () => {
  const s = await buildScenarioS({ prAlsoTouchesProtected: true });
  await checkoutTrialMerge(s.repoDir, s.b, s.h);

  const evaluation = await evaluateLocal(s.repoDir, s.a, s.h);
  const [changedPath] = PR_CHANGED_PROTECTED;
  const [newPath] = PR_NEW_PROTECTED;
  expect(evaluation.code).not.toBe(0);
  expect(evaluation.code).not.toBeNull();
  const report = `${evaluation.stdout}\n${evaluation.stderr}`;
  expect(report).toContain(changedPath);
  expect(report).toContain(newPath);

  const sync = await syncBaseConfig(s.repoDir, requireBaseSha(evaluation));
  expect(sync.code, sync.stderr).toBe(0);

  const workTree = await protectedFilesInWorkTree(s.repoDir);
  const atB = await protectedFilesAtCommit(s.repoDir, s.b);
  expect(workTree[changedPath], `PR 改过的受保护文件 ${changedPath} 应回到主干 B 的版本`).toBe(atB[changedPath]);
  expect(Object.keys(workTree), `PR 新增的受保护文件 ${newPath} 应被清掉`).not.toContain(newPath);
});

it("#353 标准 3：检出的就是 PR 头 H 本身（不是试合并提交）时，evaluate-local 输出的 base_sha 仍是 PR 记下的基准", async () => {
  const s = await buildScenarioS({ prAlsoTouchesProtected: false });
  await git(s.repoDir, ["checkout", "-q", "--detach", s.h]);

  const evaluation = await evaluateLocal(s.repoDir, s.a, s.h);
  expect(requireBaseSha(evaluation)).toBe(s.a);
});

it("#353 标准 3：检出的就是 PR 头本身、而 PR 头是把主干合进 PR 分支的合并提交时，evaluate-local 输出的 base_sha 仍是 PR 记下的基准", async () => {
  const s = await buildScenarioS({ prAlsoTouchesProtected: false });
  await git(s.repoDir, ["checkout", "-q", "pr"]);
  await git(s.repoDir, ["merge", "-q", "--no-ff", "-m", "Merge main into pr", "main"]);
  const mergedHead = await revParse(s.repoDir, "HEAD");
  expect(await revParse(s.repoDir, `${mergedHead}^1`)).toBe(s.h);
  expect(await revParse(s.repoDir, `${mergedHead}^2`)).toBe(s.b);
  await git(s.repoDir, ["checkout", "-q", "--detach", mergedHead]);

  const evaluation = await evaluateLocal(s.repoDir, s.a, mergedHead);
  expect(requireBaseSha(evaluation)).toBe(s.a);
});

it("#353 标准 3：检出的试合并提交第二个父提交不是 PR 头（PR 之后又推了新提交）时，evaluate-local 输出的 base_sha 仍是 PR 记下的基准", async () => {
  const s = await buildScenarioS({ prAlsoTouchesProtected: false });
  await git(s.repoDir, ["checkout", "-q", "pr"]);
  const laterHead = await commitFiles(s.repoDir, [PR_LATER_NORMAL_CHANGE], "H2: PR later push");
  await checkoutTrialMerge(s.repoDir, s.b, s.h);

  const evaluation = await evaluateLocal(s.repoDir, s.a, laterHead);
  expect(requireBaseSha(evaluation)).toBe(s.a);
});
