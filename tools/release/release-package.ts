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
  return {
    tag,
    version,
    commitSha,
    releaseSeq: Number.parseInt(seqRaw, 10),
    target: parseOptionalTargetOption(parsed.values["target"]),
    outDir: resolve(requireStringOption(parsed.values["out-dir"], "out-dir")),
    nodeVersionOverride: parsed.values["node-version"]?.trim(),
    publicKeyOverride: parsed.values["public-key"],
    cacheDir: parsed.values["cache-dir"],
    localNodeBin: parsed.values["local-node-bin"],
    skipSmokeTest: parsed.values["skip-smoke-test"],
  };
}

async function runCli(): Promise<void> {
  const repoRoot = DEFAULT_REPO_ROOT;
  const args = parsePackageCliArgs(process.argv.slice(2));
  const pinnedKey = await readAndValidatePinnedPublicKey(
    repoRoot,
    args.publicKeyOverride,
  );
  const nodeVersion = ReleaseVersionSchema.parse(
    args.nodeVersionOverride ?? (await readRepoNodeVersion(repoRoot)),
  );
  const result = await packageReleaseTargets({
    repoRoot,
    version: args.version,
    releaseSeq: args.releaseSeq,
    tag: args.tag,
    commitSha: args.commitSha,
    nodeVersion,
    outDir: args.outDir,
    publicKeyPath: pinnedKey.filePath,
    ...(args.target !== undefined ? { targets: [args.target] } : {}),
    ...(args.cacheDir !== undefined ? { cacheDir: resolve(args.cacheDir) } : {}),
    ...(args.localNodeBin !== undefined
      ? { localNodeBin: resolve(args.localNodeBin) }
      : {}),
    skipSmokeTest: args.skipSmokeTest,
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        outDir: result.outDir,
        tag: result.manifest.tag,
        releaseSeq: result.manifest.releaseSeq,
        publicKeyFingerprint: pinnedKey.fingerprintHex,
        artifacts: result.manifest.artifacts.map((a) => ({
          target: a.target,
          filename: a.filename,
          sizeBytes: a.sizeBytes,
          sha256: a.sha256,
        })),
      },
      null,
      2,
    )}\n`,
  );
}

runCliIfMain(import.meta.url, "发版打包", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`发版打包失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
