import { execFile } from "node:child_process";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  GitCommitShaSchema,
  RELEASE_PUBLIC_KEY_REPO_PATH,
} from "@orca-board/contract";
import { DEFAULTS_TOML_REPO_PATH } from "@orca-board/host-runtime";
import react from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";
import { streamGitArchiveToDirectory } from "./git-ops.ts";
import { resolveReleaseWorkspaceDirs } from "./workspace-closure.ts";

const execFileAsync = promisify(execFile);

const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:[^/]+\.test\.[^/]+|[^/]+-test-fixture\.[^/]+|[^/]+\.(?:integration|e2e)-helper\.[^/]+)$/u;

const EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "coverage",
  "testing",
]);

export function isExcludedFromReleaseCopy(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => EXCLUDED_DIR_NAMES.has(seg))) {
    return true;
  }
  return TEST_OR_FIXTURE_RE.test(normalized);
}

async function buildBoardStaticDist(
  repoRoot: string,
  outDir: string,
): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  const prevNodeEnv = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = "production";
  try {
    await viteBuild({
      root: resolve(repoRoot, "apps/board"),
      mode: "production",
      plugins: [react()],
      build: {
        outDir,
        emptyOutDir: true,
      },
      logLevel: "silent",
    });
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env["NODE_ENV"];
    } else {
      process.env["NODE_ENV"] = prevNodeEnv;
    }
  }
}

async function copyWorkspaceProductionFiles(
  repoRoot: string,
  stagingAppDir: string,
): Promise<void> {
  await mkdir(stagingAppDir, { recursive: true });
  for (const rootFile of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    await copyFile(join(repoRoot, rootFile), join(stagingAppDir, rootFile));
  }
  await mkdir(join(stagingAppDir, "apps/board"), { recursive: true });
  await copyFile(
    join(repoRoot, "apps/board/package.json"),
    join(stagingAppDir, "apps/board/package.json"),
  );
  const copyDirs = await resolveReleaseWorkspaceDirs(repoRoot);
  for (const relDir of copyDirs) {
    const srcRoot = join(repoRoot, relDir);
    const destRoot = join(stagingAppDir, relDir);
    await cp(srcRoot, destRoot, {
      recursive: true,
      filter: (sourcePath) => {
        const rel = relative(srcRoot, sourcePath);
        return rel.length === 0 || !isExcludedFromReleaseCopy(rel);
      },
    });
  }
}

const NON_REPRODUCIBLE_PNPM_FILES = [
  "node_modules/.modules.yaml",
  "node_modules/.pnpm-workspace-state-v1.json",
] as const;

async function stripNonReproduciblePnpmMetadata(
  stagingAppDir: string,
): Promise<void> {
  for (const rel of NON_REPRODUCIBLE_PNPM_FILES) {
    await rm(join(stagingAppDir, rel), { force: true });
  }
}

async function assertPathAbsent(fullPath: string, rel: string): Promise<void> {
  try {
    await lstat(fullPath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return;
    }
    throw err;
  }
  throw new Error(`打包产物仍残留含构建机路径/时间戳的非确定性文件：${rel}`);
}

async function installWorkspaceDepsWithOfflineFallback(
  cwd: string,
  baseArgs: readonly string[],
): Promise<void> {
  try {
    await execFileAsync("pnpm", [...baseArgs, "--offline"], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    await execFileAsync("pnpm", [...baseArgs], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
}

async function installProductionDependencies(stagingAppDir: string): Promise<void> {
  await installWorkspaceDepsWithOfflineFallback(stagingAppDir, [
    "install",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--filter",
    "@orca-board/cli...",
    "--filter",
    "@orca-board/server...",
  ]);
}

async function installBoardBuildDependencies(cleanRepoDir: string): Promise<void> {
  await installWorkspaceDepsWithOfflineFallback(cleanRepoDir, [
    "install",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--filter",
    ".",
    "--filter",
    "@orca-board/board...",
  ]);
}

async function validateStagedEntry(
  rootReal: string,
  fullPath: string,
  name: string,
): Promise<void> {
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) {
    const linkTarget = await readlink(fullPath);
    if (isAbsolute(linkTarget)) {
      throw new Error(`打包产物包含绝对符号链接（${fullPath} -> ${linkTarget}），已拒绝。`);
    }
    const resolvedTarget = await realpath(fullPath);
    const rel = relative(rootReal, resolvedTarget);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`打包产物符号链接越出目录边界（${fullPath} -> ${resolvedTarget}）。`);
    }
    return;
  }
  if (st.isFile() && name.endsWith(".node")) {
    throw new Error(`打包产物发现原生扩展 ${fullPath}，跨平台打包必须零原生扩展。`);
  }
}

async function validateStagedAppTree(stagingAppDir: string): Promise<void> {
  const rootReal = await realpath(stagingAppDir);
  const stack: string[] = [rootReal];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      await validateStagedEntry(rootReal, fullPath, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(fullPath);
      }
    }
  }
  const requiredFiles = [
    "apps/cli/src/bin.ts",
    DEFAULTS_TOML_REPO_PATH,
    RELEASE_PUBLIC_KEY_REPO_PATH,
    "apps/server/src/index.ts",
    "apps/board/dist/index.html",
  ];
  for (const rel of requiredFiles) {
    const target = join(rootReal, rel);
    if (!(await stat(target)).isFile()) {
      throw new Error(`打包产物缺少必需文件：${rel}`);
    }
  }
  for (const rel of NON_REPRODUCIBLE_PNPM_FILES) {
    await assertPathAbsent(join(rootReal, rel), rel);
  }
}

export async function prepareStagedReleaseApp(params: {
  readonly repoRoot: string;
  readonly stagingAppDir: string;
  readonly publicKeyPath: string;
}): Promise<void> {
  await copyWorkspaceProductionFiles(params.repoRoot, params.stagingAppDir);
  const pubDest = join(params.stagingAppDir, RELEASE_PUBLIC_KEY_REPO_PATH);
  await mkdir(dirname(pubDest), { recursive: true });
  await copyFile(params.publicKeyPath, pubDest);
  await Promise.all([
    buildBoardStaticDist(
      params.repoRoot,
      join(params.stagingAppDir, "apps/board/dist"),
    ),
    installProductionDependencies(params.stagingAppDir),
  ]);
  await stripNonReproduciblePnpmMetadata(params.stagingAppDir);
  await validateStagedAppTree(params.stagingAppDir);
}

export async function exportCleanCommitAndStageApp(params: {
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly stagingAppDir: string;
  readonly publicKeyPath: string;
}): Promise<void> {
  const validSha = GitCommitShaSchema.parse(params.commitSha);
  const exportWorkDir = await mkdtemp(join(tmpdir(), "orca-clean-commit-"));
  try {
    const cleanRepoDir = join(exportWorkDir, "repo");
    await streamGitArchiveToDirectory(params.repoRoot, validSha, cleanRepoDir);
    await copyWorkspaceProductionFiles(cleanRepoDir, params.stagingAppDir);
    const pubDest = join(params.stagingAppDir, RELEASE_PUBLIC_KEY_REPO_PATH);
    await mkdir(dirname(pubDest), { recursive: true });
    await copyFile(params.publicKeyPath, pubDest);
    await Promise.all([
      installProductionDependencies(params.stagingAppDir),
      (async () => {
        await installBoardBuildDependencies(cleanRepoDir);
        await buildBoardStaticDist(
          cleanRepoDir,
          join(params.stagingAppDir, "apps/board/dist"),
        );
      })(),
    ]);
    await stripNonReproduciblePnpmMetadata(params.stagingAppDir);
    await validateStagedAppTree(params.stagingAppDir);
  } finally {
    await rm(exportWorkDir, { recursive: true, force: true });
  }
}
