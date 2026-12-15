import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  extractMainPnpmLockDocument,
  tryPrepareReusableWorktreeDeps,
  unlinkReusableWorktreeNodeModules,
} from "./worktree-deps.ts";

const tempDirs: string[] = [];

const SAMPLE_MULTI_DOC_LOCK = [
  "---",
  "lockfileVersion: '9.0'",
  "importers:",
  "  .:",
  "    packageManagerDependencies:",
  "      pnpm:",
  "        version: 12.22.0",
  "---",
  "lockfileVersion: '9.0'",
  "importers:",
  "  .:",
  "    dependencies:",
  "      zod:",
  "        specifier: catalog:",
  "        version: 4.6.7",
  "",
].join("\n");

const SAMPLE_INSTALLED_LOCK = [
  "lockfileVersion: '9.0'",
  "importers:",
  "  .:",
  "    dependencies:",
  "      zod:",
  "        specifier: catalog:",
  "        version: 4.6.7",
  "",
].join("\n");

const SAMPLE_WORKSPACE_YAML = 'packages:\n  - "apps/*"\n  - "packages/*"\n';
const ROOT_PKG_JSON = '{"name":"demo-root","private":true}\n';
const CONTRACT_PKG_JSON = '{"name":"@orca-board/contract","version":"0.0.0"}\n';
const SERVER_PKG_JSON =
  '{"name":"@orca-board/server","dependencies":{"@orca-board/contract":"workspace:*","zod":"catalog:"}}\n';

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeText(baseDir: string, relPath: string, text: string): Promise<void> {
  const fullPath = join(baseDir, relPath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, text, "utf8");
}

async function writeWorkspaceManifests(rootDir: string): Promise<void> {
  await writeText(rootDir, "pnpm-lock.yaml", SAMPLE_MULTI_DOC_LOCK);
  await writeText(rootDir, "pnpm-workspace.yaml", SAMPLE_WORKSPACE_YAML);
  await writeText(rootDir, "package.json", ROOT_PKG_JSON);
  await writeText(rootDir, "packages/contract/package.json", CONTRACT_PKG_JSON);
  await writeText(rootDir, "packages/contract/src/index.ts", "export const v = 1;\n");
  await writeText(rootDir, "apps/server/package.json", SERVER_PKG_JSON);
}

async function createInstalledDonorWorkspace(): Promise<string> {
  const donorDir = await makeTempDir("orca-wt-donor-");
  await writeWorkspaceManifests(donorDir);
  await writeText(donorDir, "packages/contract/src/index.ts", "export const v = 'NEW_DONOR';\n");

  await writeText(donorDir, "node_modules/.modules.yaml", "virtualStoreDir: .pnpm\n");
  await writeText(donorDir, "node_modules/.pnpm/lock.yaml", SAMPLE_INSTALLED_LOCK);
  await writeText(
    donorDir,
    "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js",
    "export const z = 1;\n",
  );
  await writeText(donorDir, "node_modules/.bin/vitest", "#!/bin/sh\n");
  await writeText(donorDir, "node_modules/.vitest-cache/stale.json", "{}");

  await symlink(".pnpm/zod@4.6.7/node_modules/zod", join(donorDir, "node_modules/zod"));
  await mkdir(join(donorDir, "node_modules/@orca-board"), { recursive: true });
  await symlink(
    "../../packages/contract",
    join(donorDir, "node_modules/@orca-board/contract"),
  );

  await mkdir(join(donorDir, "apps/server/node_modules/@orca-board"), { recursive: true });
  await symlink(
    "../../../node_modules/.pnpm/zod@4.6.7/node_modules/zod",
    join(donorDir, "apps/server/node_modules/zod"),
  );
  // 故意用绝对路径验证：即使宿主子包使用绝对路径符号链接，工作树骨架也必须重定向到旧代码目录
  await symlink(
    join(donorDir, "packages/contract"),
    join(donorDir, "apps/server/node_modules/@orca-board/contract"),
  );
  return donorDir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

it("extractMainPnpmLockDocument 同时兼容 pnpm v12 多文档锁文件与单文档锁文件", () => {
  expect(extractMainPnpmLockDocument(SAMPLE_MULTI_DOC_LOCK)).toBe(SAMPLE_INSTALLED_LOCK);
  expect(extractMainPnpmLockDocument(SAMPLE_INSTALLED_LOCK)).toBe(SAMPLE_INSTALLED_LOCK);
  expect(extractMainPnpmLockDocument(`---\r\n${SAMPLE_INSTALLED_LOCK.replaceAll("\n", "\r\n")}`)).toBe(
    SAMPLE_INSTALLED_LOCK,
  );
});

it("依赖完全一致时复用宿主 .pnpm，同时将仓内子包重定向到旧代码工作树并排除运行缓存", async () => {
  const donorDir = await createInstalledDonorWorkspace();
  const worktreeDir = await makeTempDir("orca-wt-old-");
  await writeWorkspaceManifests(worktreeDir);
  await writeText(worktreeDir, "packages/contract/src/index.ts", "export const v = 'OLD_BASE';\n");

  const reused = await tryPrepareReusableWorktreeDeps({
    worktreeDir,
    candidateDonorRoots: [join(worktreeDir, "non-existent-bare-repo"), donorDir],
  });
  expect(reused).toBe(true);

  const donorReal = await realpath(donorDir);
  const worktreeReal = await realpath(worktreeDir);

  expect(await realpath(join(worktreeDir, "node_modules/zod/index.js"))).toBe(
    join(donorReal, "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js"),
  );
  expect(await realpath(join(worktreeDir, "apps/server/node_modules/zod/index.js"))).toBe(
    join(donorReal, "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js"),
  );

  // 仓内子包必须解析到旧代码 worktreeDir，绝不能穿透到 donorDir 的新代码
  expect(await realpath(join(worktreeDir, "node_modules/@orca-board/contract"))).toBe(
    join(worktreeReal, "packages/contract"),
  );
  expect(await realpath(join(worktreeDir, "apps/server/node_modules/@orca-board/contract"))).toBe(
    join(worktreeReal, "packages/contract"),
  );
  expect(
    await readFile(
      join(worktreeDir, "apps/server/node_modules/@orca-board/contract/src/index.ts"),
      "utf8",
    ),
  ).toContain("OLD_BASE");

  await expect(lstat(join(worktreeDir, "node_modules/.vitest-cache"))).rejects.toThrow();

  await unlinkReusableWorktreeNodeModules(worktreeDir);
  await expect(lstat(join(worktreeDir, "node_modules"))).rejects.toThrow();
  await expect(lstat(join(worktreeDir, "apps/server/node_modules"))).rejects.toThrow();
  // 宿主 node_modules/.pnpm 内容完好无损
  expect(
    await readFile(
      join(donorDir, "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js"),
      "utf8",
    ),
  ).toContain("export const z = 1;");
});

it("当 pnpm-lock.yaml、已安装 .pnpm/lock.yaml、pnpm-workspace.yaml、.npmrc 或任意 package.json 不一致时拒绝复用以回退完整安装", async () => {
  const donorDir = await createInstalledDonorWorkspace();

  const lockChangedWt = await makeTempDir("orca-wt-lock-diff-");
  await writeWorkspaceManifests(lockChangedWt);
  await writeText(lockChangedWt, "pnpm-lock.yaml", `${SAMPLE_MULTI_DOC_LOCK}# lock-changed\n`);
  expect(
    await tryPrepareReusableWorktreeDeps({
      worktreeDir: lockChangedWt,
      candidateDonorRoots: [donorDir],
    }),
  ).toBe(false);

  const subPkgChangedWt = await makeTempDir("orca-wt-pkg-diff-");
  await writeWorkspaceManifests(subPkgChangedWt);
  await writeText(
    subPkgChangedWt,
    "apps/server/package.json",
    '{"name":"@orca-board/server","dependencies":{"zod":"catalog:"}}\n',
  );
  expect(
    await tryPrepareReusableWorktreeDeps({
      worktreeDir: subPkgChangedWt,
      candidateDonorRoots: [donorDir],
    }),
  ).toBe(false);

  const npmrcChangedWt = await makeTempDir("orca-wt-npmrc-diff-");
  await writeWorkspaceManifests(npmrcChangedWt);
  await writeText(npmrcChangedWt, ".npmrc", "shamefully-hoist=true\n");
  expect(
    await tryPrepareReusableWorktreeDeps({
      worktreeDir: npmrcChangedWt,
      candidateDonorRoots: [donorDir],
    }),
  ).toBe(false);

  // 宿主磁盘 pnpm-lock.yaml 已改但尚未重跑 pnpm install（.pnpm/lock.yaml 陈旧）时同样拒绝复用
  await writeText(donorDir, "node_modules/.pnpm/lock.yaml", `${SAMPLE_INSTALLED_LOCK}# stale\n`);
  const cleanWt = await makeTempDir("orca-wt-stale-donor-");
  await writeWorkspaceManifests(cleanWt);
  expect(
    await tryPrepareReusableWorktreeDeps({
      worktreeDir: cleanWt,
      candidateDonorRoots: [donorDir],
    }),
  ).toBe(false);
});
