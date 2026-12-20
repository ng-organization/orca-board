import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { GitCommitShaSchema, RELEASE_PUBLIC_KEY_REPO_PATH } from "@orca-board/contract";
import { build as viteBuild } from "vite";
import { bundleShimSnapshotToDir } from "../../guard/install-shims/shim-snapshot-bundle.ts";
import { formatUnknownError } from "../../quality/check-shared.ts";
import { streamGitArchiveToDirectory } from "./git-ops.ts";
import { NON_REPRODUCIBLE_PNPM_FILES, validateStagedAppTree } from "./staged-tree.ts";
import { resolveReleaseWorkspaceDirs } from "./workspace-closure.ts";

export { validateStagedAppTree };

const execFileAsync = promisify(execFile);

const TEST_OR_FIXTURE_RE =
  /(?:^|\/)(?:[^/]+\.test\.[^/]+|[^/]+-test-fixture\.[^/]+|[^/]+\.(?:integration|e2e)-helper\.[^/]+)$/u;

const EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "coverage",
  "testing",
]);

function unwrapAllSettled(results: readonly PromiseSettledResult<unknown>[]): void {
  for (const res of results) {
    if (res.status === "rejected") {
      const reason: unknown = res.reason;
      throw reason instanceof Error ? reason : new Error(formatUnknownError(reason));
    }
  }
}

export function isExcludedFromReleaseCopy(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => EXCLUDED_DIR_NAMES.has(seg))) {
    return true;
  }
  return TEST_OR_FIXTURE_RE.test(normalized);
}

async function buildBoardStaticDist(repoRoot: string, outDir: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  const prevNodeEnv = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = "production";
  try {
    await viteBuild({
      root: resolve(repoRoot, "apps/board"),
      mode: "production",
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

async function stageBundledShims(params: {
  readonly sourceRoot: string;
  readonly stagingAppDir: string;
  readonly commitSha: string | null;
}): Promise<void> {
  const nodeVersion = (await readFile(join(params.sourceRoot, ".node-version"), "utf8")).trim();
  const sourceCommit = params.commitSha !== null ? params.commitSha.slice(0, 8) : null;
  await bundleShimSnapshotToDir({
    sourceRoot: params.sourceRoot,
    stagingDir: join(params.stagingAppDir, "shims"),
    bashBin: "/bin/bash",
    sourceCommit,
    nodeVersion,
    fallbackCommitLabel: "release",
    lockReadonly: false,
  });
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

async function stripNonReproduciblePnpmMetadata(stagingAppDir: string): Promise<void> {
  for (const rel of NON_REPRODUCIBLE_PNPM_FILES) {
    await rm(join(stagingAppDir, rel), { force: true });
  }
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

async function installCleanRepoBuildDependencies(cleanRepoDir: string): Promise<void> {
  await installWorkspaceDepsWithOfflineFallback(cleanRepoDir, [
    "install",
    "--prod",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--filter",
    ".",
    "--filter",
    "@orca-board/board...",
    "--filter",
    "@orca-board/host-runtime...",
  ]);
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
  unwrapAllSettled(
    await Promise.allSettled([
      (async () => {
        // Run both Vite/Rolldown builds serially to avoid racing on global process.env.NODE_ENV.
        await buildBoardStaticDist(
          params.repoRoot,
          join(params.stagingAppDir, "apps/board/dist"),
        );
        await stageBundledShims({
          sourceRoot: params.repoRoot,
          stagingAppDir: params.stagingAppDir,
          commitSha: null,
        });
      })(),
      installProductionDependencies(params.stagingAppDir),
    ]),
  );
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
    unwrapAllSettled(
      await Promise.allSettled([
        installProductionDependencies(params.stagingAppDir),
        (async () => {
          await installCleanRepoBuildDependencies(cleanRepoDir);
          // Run both Vite/Rolldown builds serially to avoid racing on global process.env.NODE_ENV.
          await buildBoardStaticDist(
            cleanRepoDir,
            join(params.stagingAppDir, "apps/board/dist"),
          );
          await stageBundledShims({
            sourceRoot: cleanRepoDir,
            stagingAppDir: params.stagingAppDir,
            commitSha: validSha,
          });
        })(),
      ]),
    );
    await stripNonReproduciblePnpmMetadata(params.stagingAppDir);
    await validateStagedAppTree(params.stagingAppDir);
  } finally {
    await rm(exportWorkDir, { recursive: true, force: true });
  }
}
