import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  GitCommitShaSchema,
  RELEASE_TARGETS,
  ReleaseTargetSchema,
  ReleaseVersionSchema,
  parseReleaseTagToVersion,
  type ReleaseTarget,
} from "@orca-board/contract";
import { formatUnknownError, runCliIfMain } from "../quality/check-shared.ts";
import {
  packageReleaseTargets,
  readRepoNodeVersion,
} from "./packaging/bundle.ts";
import { stageReleaseTargetDir } from "./packaging/direct-stage.ts";
import { readAndValidatePinnedPublicKey } from "./signing/crypto.ts";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../..");

function requireStringOption(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error(`缺少必需参数 --${name}。`);
  }
  return trimmed;
}

function parseOptionalTargetOption(raw: string | undefined): ReleaseTarget | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  const parsed = ReleaseTargetSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error(
      `非法 --target "${raw}"，支持的目标：${RELEASE_TARGETS.join(", ")}。`,
    );
  }
  return parsed.data;
}

function resolvePackageDestination(
  rawOutDir: string | undefined,
  rawStageDir: string | undefined,
  target: ReleaseTarget | undefined,
):
  | { readonly mode: "archive"; readonly outDir: string }
  | { readonly mode: "direct-stage"; readonly stageDir: string; readonly target: ReleaseTarget } {
  const hasOut = rawOutDir !== undefined && rawOutDir.trim().length > 0;
  const hasStage = rawStageDir !== undefined && rawStageDir.trim().length > 0;
  if (hasOut && hasStage) {
    throw new Error("不能同时指定 --out-dir 和 --stage-dir。");
  }
  if (hasStage) {
    if (target === undefined) {
      throw new Error("--stage-dir 模式必须同时指定 --target。");
    }
    return { mode: "direct-stage", stageDir: resolve(rawStageDir.trim()), target };
  }
  return { mode: "archive", outDir: resolve(requireStringOption(rawOutDir, "out-dir")) };
}

function parsePackageCliArgs(argv: readonly string[]) {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const parsed = parseArgs({
    args: [...normalized],
    options: {
      tag: { type: "string" },
      commit: { type: "string" },
      seq: { type: "string" },
      target: { type: "string" },
      "out-dir": { type: "string" },
      "stage-dir": { type: "string" },
      "node-version": { type: "string" },
      "public-key": { type: "string" },
      "cache-dir": { type: "string" },
      "local-node-bin": { type: "string" },
      "skip-smoke-test": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const tag = requireStringOption(parsed.values["tag"], "tag");
  const version = parseReleaseTagToVersion(tag);
  if (version === null) {
    throw new Error(`非法标签 "${tag}"，必须是 vX.Y.Z。`);
  }
  const commitSha = GitCommitShaSchema.parse(
    requireStringOption(parsed.values["commit"], "commit"),
  );
  const seqRaw = requireStringOption(parsed.values["seq"], "seq");
  if (!/^[1-9][0-9]*$/u.test(seqRaw)) {
    throw new Error(`--seq 必须是正整数（收到 "${seqRaw}"）。`);
  }
  const target = parseOptionalTargetOption(parsed.values["target"]);
  const destination = resolvePackageDestination(
    parsed.values["out-dir"],
    parsed.values["stage-dir"],
    target,
  );
  return {
    tag,
    version,
    commitSha,
    releaseSeq: Number.parseInt(seqRaw, 10),
    target,
    destination,
    nodeVersionOverride: parsed.values["node-version"]?.trim(),
    publicKeyOverride: parsed.values["public-key"],
    cacheDir: parsed.values["cache-dir"],
    localNodeBin: parsed.values["local-node-bin"],
    skipSmokeTest: parsed.values["skip-smoke-test"],
  };
}

async function runDirectStageMode(
  shared: Omit<Parameters<typeof stageReleaseTargetDir>[0], "stageDir" | "target">,
  stageDir: string,
  target: ReleaseTarget,
  fingerprintHex: string,
): Promise<void> {
  const staged = await stageReleaseTargetDir({ ...shared, stageDir, target });
  const summary = {
    stageDir: staged.stageDir, target: staged.target, tag: staged.metadata.tag,
    releaseSeq: staged.metadata.releaseSeq, buildId: staged.buildId,
    nodeLinkMode: staged.nodeLinkMode, publicKeyFingerprint: fingerprintHex,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

async function runCli(): Promise<void> {
  const repoRoot = DEFAULT_REPO_ROOT;
  const args = parsePackageCliArgs(process.argv.slice(2));
  const pinnedKey = await readAndValidatePinnedPublicKey(repoRoot, args.publicKeyOverride);
  const nodeVersion = ReleaseVersionSchema.parse(args.nodeVersionOverride ?? (await readRepoNodeVersion(repoRoot)));
  const shared = {
    repoRoot, version: args.version, releaseSeq: args.releaseSeq, tag: args.tag,
    commitSha: args.commitSha, nodeVersion, publicKeyPath: pinnedKey.filePath,
    ...(args.cacheDir !== undefined ? { cacheDir: resolve(args.cacheDir) } : {}),
    ...(args.localNodeBin !== undefined ? { localNodeBin: resolve(args.localNodeBin) } : {}),
  };
  if (args.destination.mode === "direct-stage") {
    await runDirectStageMode(shared, args.destination.stageDir, args.destination.target, pinnedKey.fingerprintHex);
    return;
  }
  const result = await packageReleaseTargets({
    ...shared,
    outDir: args.destination.outDir,
    ...(args.target !== undefined ? { targets: [args.target] } : {}),
    skipSmokeTest: args.skipSmokeTest,
  });
  const summary = {
    outDir: result.outDir, tag: result.manifest.tag, releaseSeq: result.manifest.releaseSeq,
    publicKeyFingerprint: pinnedKey.fingerprintHex,
    artifacts: result.manifest.artifacts.map((a) => ({
      target: a.target, filename: a.filename, sizeBytes: a.sizeBytes, sha256: a.sha256,
    })),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

runCliIfMain(import.meta.url, "发版打包", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`发版打包失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
