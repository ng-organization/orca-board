import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeToolVersion } from "@orca-board/host-runtime";
import { build as viteBuild } from "vite";
import { rewriteScriptShebang } from "./shim-installer-render.ts";
import { computeSnapshotDigest, lockSnapshotReadonly } from "./shim-integrity.ts";

export const WORKSPACE_PACKAGE_NAMES = [
  "contract",
  "host-runtime",
  "leak-scan",
  "outbound-args",
] as const;

function resolveWorkspaceFallbackAliases(
  sourceRoot: string,
): Readonly<Record<string, string>> {
  const aliases: Record<string, string> = {};
  for (const pkg of WORKSPACE_PACKAGE_NAMES) {
    const installedEntry = join(sourceRoot, "node_modules", "@orca-board", pkg);
    const localSourceEntry = join(sourceRoot, "packages", pkg, "src", "index.ts");
    if (!existsSync(installedEntry) && existsSync(localSourceEntry)) {
      aliases[`@orca-board/${pkg}`] = localSourceEntry;
    }
  }
  return aliases;
}

/**
 * 工作区包按「没人用就不带」处理。不这样做，从包入口取一个小函数会把整个包带进来，
 * git 替身每条命令都得装载原话库那一大块（#1360）。
 * 这几个包装载时并非什么都不做：contract 会拼装并校验接口定义（不合格就抛错），带进来的 oRPC 还往全局登记错误类。
 * 这些跟防泄露无关，摇掉没事；但快照里不许指望这四个包靠装载时的登记生效。
 */
const WORKSPACE_SOURCE_RE = new RegExp(
  `[\\\\/]packages[\\\\/](?:${WORKSPACE_PACKAGE_NAMES.join("|")})[\\\\/]src[\\\\/]`,
  "u",
);

async function bundleGuardEntries(
  sourceRoot: string,
  stagingDir: string,
): Promise<void> {
  const alias = resolveWorkspaceFallbackAliases(sourceRoot);
  await viteBuild({
    root: sourceRoot,
    configFile: false,
    logLevel: "silent",
    resolve: {
      conditions: ["node", "import", "default"],
      ...(Object.keys(alias).length > 0 ? { alias } : {}),
    },
    build: {
      outDir: stagingDir,
      emptyOutDir: true,
      target: "node22",
      ssr: true,
      // Rolldown emits non-deterministic chunk hashes across export paths when minify is false.
      minify: true,
      rolldownOptions: {
        cwd: sourceRoot,
        treeshake: { moduleSideEffects: (id: string) => !WORKSPACE_SOURCE_RE.test(id) },
        input: {
          "check-git-push": join(sourceRoot, "tools", "check-git-push.ts"),
          "check-outbound-github": join(sourceRoot, "tools", "check-outbound-github.ts"),
          "owner-quote": join(sourceRoot, "tools", "guard", "owner-quote", "owner-quote.ts"),
        },
        external: [/^node:/u],
        output: {
          format: "es",
          entryFileNames: "[name].mjs",
          chunkFileNames: "chunks/[name]-[hash].mjs",
          comments: false,
        },
      },
    },
    ssr: { noExternal: true },
  });
}

interface BundleShimSnapshotParams {
  readonly sourceRoot: string;
  readonly stagingDir: string;
  readonly bashBin: string;
  readonly sourceCommit: string | null;
  readonly nodeVersion: string;
  readonly fallbackCommitLabel?: string;
  readonly lockReadonly: boolean;
}

interface BundledShimSnapshotInfo {
  readonly version: string;
  readonly digest: string;
  readonly sourceCommit: string | null;
  readonly nodeVersion: string;
}

export async function bundleShimSnapshotToDir(
  params: BundleShimSnapshotParams,
): Promise<BundledShimSnapshotInfo> {
  await mkdir(params.stagingDir, { recursive: true });
  await bundleGuardEntries(params.sourceRoot, params.stagingDir);
  const rawHook = await readFile(
    join(params.sourceRoot, "tools", "git-push-hooks", "pre-push"),
    "utf8",
  );
  await mkdir(join(params.stagingDir, "git-push-hooks"), { recursive: true });
  const hookDest = join(params.stagingDir, "git-push-hooks", "pre-push");
  await writeFile(hookDest, rewriteScriptShebang(rawHook, params.bashBin), "utf8");
  await chmod(hookDest, params.lockReadonly ? 0o555 : 0o755);

  const preManifestDigest = await computeSnapshotDigest(params.stagingDir, {
    requireManifest: false,
  });
  if (!preManifestDigest.ok) {
    throw new Error(`打包快照校验失败：${preManifestDigest.reason}`);
  }
  const commitPrefix = params.sourceCommit ?? params.fallbackCommitLabel ?? "nogit";
  const version = `${commitPrefix}-${preManifestDigest.digest.slice(0, 8)}`;
  const normalizedNodeVersion = normalizeToolVersion(params.nodeVersion);
  await writeFile(
    join(params.stagingDir, "manifest.json"),
    `${JSON.stringify(
      {
        version,
        sourceCommit: params.sourceCommit,
        nodeVersion: normalizedNodeVersion,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const finalDigest = await computeSnapshotDigest(params.stagingDir);
  if (!finalDigest.ok) {
    throw new Error(`计算快照最终摘要失败：${finalDigest.reason}`);
  }
  if (params.lockReadonly) {
    await lockSnapshotReadonly(params.stagingDir);
  }
  return {
    version,
    digest: finalDigest.digest,
    sourceCommit: params.sourceCommit,
    nodeVersion: normalizedNodeVersion,
  };
}
