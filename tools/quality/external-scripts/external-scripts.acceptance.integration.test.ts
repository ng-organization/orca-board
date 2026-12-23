// #1208 验收预写：「主干当前内容能过」，和命令入口的退出码、输出。不连网：真仓库那条换掉核单子的两个函数，临时仓库里没有记号。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createIsolatedToolBin, runRealGit, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createDefaultSource } from "../check-stopgap.ts";
import { runCheck } from "./external-scripts.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/check-external-scripts.ts");
const SCRIPT = "~/.cache/orca-board/run-all.sh";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-external-scripts-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runOnRepo(docText: string): Promise<{ readonly code: number | null; readonly output: string }> {
  const tools = await createIsolatedToolBin({ dir: join(root, "bin"), hostEnv: process.env, includeGit: true });
  if (tools.realGitPath === null) throw new Error("缺少 git");
  // 没有 gh、没有令牌、没有 origin：只要去要凭证就会失败。
  const env = { PATH: tools.binDir, HOME: join(root, "home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const repo = join(root, "repo");
  await mkdir(join(repo, "docs"), { recursive: true });
  await writeFile(join(repo, "docs/dev.md"), docText);
  await runRealGit(tools.realGitPath, repo, ["init", "-q", "-b", "main"], env);
  await runRealGit(tools.realGitPath, repo, ["add", "docs/dev.md"], env);
  const result = await spawnCommand({ bin: process.execPath, args: [ENTRY], cwd: repo, env });
  return { code: result.code, output: `${result.stdout}\n${result.stderr}` };
}

it("#1208 怎么算成功第 2 条：主干当前内容能过", async () => {
  const result = await runCheck({
    ...createDefaultSource(REPO_ROOT),
    resolveCredentialsAndRepo: () => Promise.resolve({ repo: { owner: "example-org", repo: "example-repo" }, token: "test-token-value" }),
    lookupIssue: () => Promise.resolve({ kind: "open", title: "不联网，一律当没关" }),
  });
  expect(result.violations).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.checkedFiles).toBeGreaterThan(0);
});

it("#1208 留言一.2：命令有违规时非 0 退出，输出里有「文件:行:列」", async () => {
  const line = `先跑 ${SCRIPT}`;
  const result = await runOnRepo(`# 说明\n${line}\n`);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain(`docs/dev.md:2:${String(line.indexOf(SCRIPT) + 1)}`);
});

it("#1208 留言一.4：没有违规时命令退出码 0，没凭证也能跑", async () => {
  const result = await runOnRepo("# 说明\n配置在 ~/.config/orca-board/config.toml\n");
  expect(result.code, result.output).toBe(0);
});
