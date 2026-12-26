// #1708 验收预写（集成）：扫真仓库文件（核单子用假来源不联网），验证新范围确实纳入扫描、
// 主干上除挂记号外一处不红，并验证命令行入口退出码与输出格式。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createIsolatedToolBin, runRealGit, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createDefaultSource } from "../check-stopgap.ts";
import { runCheck, sg } from "./external-scripts.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/check-external-scripts.ts");
const FIX_HINT_RE = /请|改用|放进|移到|不要|改为|查找|通过|路径模块|过渡/u;

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-hardcoded-loc-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runCliOnFiles(
  files: Readonly<Record<string, string>>,
): Promise<{ readonly code: number | null; readonly output: string }> {
  const tools = await createIsolatedToolBin({ dir: join(root, "bin"), hostEnv: process.env, includeGit: true });
  if (tools.realGitPath === null) throw new Error("缺少 git");
  const env = {
    PATH: tools.binDir,
    HOME: join(root, "home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(root, "repo");
  const paths = Object.keys(files);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(repo, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  }
  await runRealGit(tools.realGitPath, repo, ["init", "-q", "-b", "main"], env);
  await runRealGit(tools.realGitPath, repo, ["add", "--", ...paths], env);
  const result = await spawnCommand({ bin: process.execPath, args: [ENTRY], cwd: repo, env });
  return { code: result.code, output: `${result.stdout}\n${result.stderr}` };
}

it("#1708 要做的第 1 条：扫真仓库时覆盖 .sh、.toml、.md、.githooks 和源码文件", async () => {
  const readFiles = new Set<string>();
  const base = createDefaultSource(REPO_ROOT);
  await runCheck({
    ...base,
    readTrackedFileText: (file) => {
      readFiles.add(file);
      return base.readTrackedFileText(file);
    },
    resolveCredentialsAndRepo: () =>
      Promise.resolve({ repo: { owner: "example-org", repo: "example-repo" }, token: "test-token-value" }),
    lookupIssue: () => Promise.resolve({ kind: "open", title: "不联网，一律当没关" }),
  });

  const requiredFiles = [
    "tools/install-gitleaks.sh",
    "tools/testing/temp-cleanup/test-temp-cleanup.toml",
    "README.md",
    ".githooks/pre-push",
    "apps/server/src/adapters/remote-file-slice-reader.ts",
    "apps/cli/src/system-service/service-spec.ts",
    "packages/host-runtime/src/release/install-receipt.ts",
  ];
  expect(requiredFiles.filter((file) => !readFiles.has(file))).toEqual([]);
});

it("#1708 怎么算成功第 3 条：主干当前内容除挂着记号的以外一处不红（不联网）", async () => {
  const result = await runCheck({
    ...createDefaultSource(REPO_ROOT),
    resolveCredentialsAndRepo: () =>
      Promise.resolve({ repo: { owner: "example-org", repo: "example-repo" }, token: "test-token-value" }),
    lookupIssue: () => Promise.resolve({ kind: "open", title: "不联网，一律当没关" }),
  });
  expect(result.violations).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.checkedFiles).toBeGreaterThan(0);
});

it("#1708 命令行入口：新范围里有裸调 python3 或写死路径时非 0 退出，报出文件、行号和该怎么写", async () => {
  const result = await runCliOnFiles({
    "tools/sample.sh": "#!/usr/bin/env bash\npython3 -m zipfile -e a.zip out\n",
  });
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("tools/sample.sh:2:");
  expect(result.output).toMatch(FIX_HINT_RE);
});

it("#1708 命令行入口：仅包含路径模块默认表与测试样例路径时退出码 0（无需凭证）", async () => {
  const result = await runCliOnFiles({
    "packages/host-runtime/src/paths/default-dirs.ts": 'export const BREW = ["/opt/homebrew/bin"] as const;\n',
    "apps/server/src/sample.test.ts": 'export const HOME = "/home/demo-user/work/repo";\n',
  });
  expect(result.code, result.output).toBe(0);
});

it("#1708 命令行入口：新范围里带记号但无凭证时非 0 退出（说明确实接入了核单子逻辑）", async () => {
  const result = await runCliOnFiles({
    "tools/sample.sh": `#!/usr/bin/env bash\npython3 -V # ${sg("(#1706)")}\n`,
  });
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("tools/sample.sh:2:");
});
