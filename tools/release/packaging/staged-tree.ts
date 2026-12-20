import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, readlink, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative } from "node:path";
import { promisify } from "node:util";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH,
  RELEASE_TARGETS,
  ReleaseBuildIdSchema,
  deriveBoardBuildId,
  extractBoardScriptPaths,
  formatReleaseChecksums,
  parseJson,
  serializeReleaseManifest,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
} from "@orca-board/contract";
import { DEFAULTS_TOML_REPO_PATH, ORCA_HOME_ENV } from "@orca-board/host-runtime";
import { z } from "zod";
import { extractStrictTarGz } from "./tar-fs.ts";

const execFileAsync = promisify(execFile);

const ORCHESTRATION_TABLES_REPO_PATH = posix.join(
  posix.dirname(DEFAULTS_TOML_REPO_PATH),
  "orchestration-tables.toml",
);

const REQUIRED_BUNDLED_SHIM_FILES = [
  "shims/check-git-push.mjs",
  "shims/check-outbound-github.mjs",
  "shims/owner-quote.mjs",
  "shims/git-push-hooks/pre-push",
  "shims/manifest.json",
] as const;

export const NON_REPRODUCIBLE_PNPM_FILES = [
  "node_modules/.modules.yaml",
  "node_modules/.pnpm-workspace-state-v1.json",
] as const;

const BundledShimManifestSchema = z.looseObject({
  version: z.string().min(1),
  nodeVersion: z.string().min(1),
});

const SmokeVersionSchema = z.object({
  contractVersion: z.string().min(1),
});

export type PackagedManifestSummary = Omit<ReleaseManifest, "artifacts"> & {
  readonly artifacts: readonly ReleaseArtifactEntry[];
};

export function renderOrcaLauncherScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'exec "$SCRIPT_DIR/node" "$SCRIPT_DIR/../app/apps/cli/src/bin.ts" "$@"',
    "",
  ].join("\n");
}

export async function smokeTestPackedArchive(archivePath: string): Promise<void> {
  const smokeDir = await mkdtemp(join(tmpdir(), "orca-release-smoke-"));
  try {
    await extractStrictTarGz(archivePath, smokeDir);
    const orcaBin = join(smokeDir, "bin", "orca");
    const { stdout } = await execFileAsync(orcaBin, ["--version"], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: smokeDir,
        [ORCA_HOME_ENV]: join(smokeDir, "orca-home"),
      },
      timeout: 10_000,
    });
    parseJson(stdout, SmokeVersionSchema);
  } finally {
    await rm(smokeDir, { recursive: true, force: true });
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

async function assertRequiredStagedFile(rootReal: string, rel: string): Promise<void> {
  const target = join(rootReal, rel);
  let info;
  try {
    info = await stat(target);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      throw new Error(`打包产物缺少必需文件：${rel}`, { cause: err });
    }
    throw err;
  }
  if (!info.isFile() || info.size === 0) {
    throw new Error(`打包产物必需文件无效或为空：${rel}`);
  }
  if (rel === "shims/git-push-hooks/pre-push" && (info.mode & 0o111) === 0) {
    throw new Error(`打包产物钩子缺少可执行权限：${rel}`);
  }
  if (rel === "shims/manifest.json") {
    parseJson(await readFile(target, "utf8"), BundledShimManifestSchema);
  }
}

export async function validateStagedAppTree(stagingAppDir: string): Promise<void> {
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
    ORCHESTRATION_TABLES_REPO_PATH,
    RELEASE_PUBLIC_KEY_REPO_PATH,
    "apps/server/src/index.ts",
    "apps/board/dist/index.html",
    ...REQUIRED_BUNDLED_SHIM_FILES,
  ];
  for (const rel of requiredFiles) {
    await assertRequiredStagedFile(rootReal, rel);
  }
  for (const rel of NON_REPRODUCIBLE_PNPM_FILES) {
    await assertPathAbsent(join(rootReal, rel), rel);
  }
}

export async function deriveStagedAppBuildId(
  stagingAppDir: string,
  fallbackCommitSha?: string,
): Promise<string> {
  const boardDistDir = join(stagingAppDir, "apps", "board", "dist");
  let indexHtml: string;
  try {
    indexHtml = await readFile(join(boardDistDir, "index.html"), "utf8");
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      "code" in err &&
      err.code === "ENOENT" &&
      fallbackCommitSha !== undefined &&
      fallbackCommitSha.length >= 12
    ) {
      return ReleaseBuildIdSchema.parse(`commit-${fallbackCommitSha.slice(0, 12)}`);
    }
    throw err;
  }
  const scriptPaths = extractBoardScriptPaths(indexHtml);
  const scriptContents = await Promise.all(
    scriptPaths.map((relPath) => readFile(join(boardDistDir, relPath.slice(1)), "utf8")),
  );
  const buildId = deriveBoardBuildId(indexHtml, scriptContents);
  if (buildId === null || !ReleaseBuildIdSchema.safeParse(buildId).success) {
    throw new Error("无法从 apps/board/dist/index.html 推导出合法的 buildId。");
  }
  return buildId;
}

export function formatManifestAndChecksums(
  manifest: PackagedManifestSummary,
  isFullRelease: boolean,
): { readonly manifestText: string; readonly checksumsText: string } {
  if (isFullRelease) {
    const full: ReleaseManifest = { ...manifest, artifacts: [...manifest.artifacts] };
    return {
      manifestText: serializeReleaseManifest(full),
      checksumsText: formatReleaseChecksums(full),
    };
  }
  const sortedArtifacts = [...manifest.artifacts].sort(
    (a, b) => RELEASE_TARGETS.indexOf(a.target) - RELEASE_TARGETS.indexOf(b.target),
  );
  const checksumLines = [...sortedArtifacts]
    .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
    .map((entry) => `${entry.sha256}  ${entry.filename}`);
  return {
    manifestText: `${JSON.stringify({ ...manifest, artifacts: sortedArtifacts }, null, 2)}\n`,
    checksumsText: `${checksumLines.join("\n")}\n`,
  };
}
