import { join } from "node:path";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH,
  resolveReleaseTarget,
  type InstallMethod,
  type InstalledReleaseMetadata,
} from "@orca-board/contract";
import {
  LOOPBACK_HOST,
  ORCA_INSTALL_ROOT_ENV,
  cleanupExtractedDestination,
  extractArchiveIntoVersionDir,
  extractTarGzToEmptyDir,
  inspectTarGzFile,
  readManifestAndSignatureFiles,
  releaseMetadataMatchesManifest,
  resolveRuntimePaths,
  type ParsedUpgradeCliFlags,
  type ResolvedRuntimePaths,
  type TarGzExtractErrorCode,
  type TarInspectResult,
} from "@orca-board/host-runtime";
export { extractArchiveIntoVersionDir };
import {
  CLI_DETAIL_I18N_KEYS,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS } from "../system-service/service-command.ts";
import { inspectInstalledServiceRuntime } from "../system-service/service-installed.ts";
import { installDarwinService, restartDarwinService } from "../system-service/service-ops-darwin.ts";
import { installLinuxService, restartLinuxService } from "../system-service/service-ops-linux.ts";
import { defaultIsProcessAlive, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  buildServiceEnvironment,
  normalizeServicePlatform,
  resolveManagedInstallPaths,
  resolveServiceFiles,
  resolveServiceIdentity,
  type ServiceIdentity,
  type ServicePlatform,
} from "../system-service/service-spec.ts";
import type { ServiceMutationOutput, ServiceOpContext, ServiceOpResult } from "../system-service/service-types.ts";
import {
  buildReleaseFailure,
  deriveVersionDirBuildId,
  readInstalledReleaseMetadata,
  verifySignedReleaseArtifact,
  type VerifiedReleaseArtifactResult,
  type VerifySignedReleaseArtifactOptions,
} from "./artifact-verify.ts";
import type { ReleaseVerificationErrorCode } from "./verify.ts";

export type ExtractArchiveErrorCode =
  | ReleaseVerificationErrorCode
  | TarGzExtractErrorCode
  | "METADATA_MISMATCH";

export interface ExtractVerifiedReleaseArchiveOptions extends VerifySignedReleaseArtifactOptions {
  readonly destDir: string;
}

export type ExtractVerifiedReleaseArchiveResult =
  | (VerifiedReleaseArtifactResult & {
      readonly destDir: string;
      readonly metadata: InstalledReleaseMetadata;
    })
  | {
      readonly ok: false;
      readonly code: ExtractArchiveErrorCode;
      readonly message: string;
      readonly installedSeq?: number;
      readonly candidateSeq?: number;
    };

export function inspectReleaseArchiveTarGz(archivePath: string): Promise<TarInspectResult> {
  return inspectTarGzFile(archivePath);
}

export async function extractVerifiedReleaseArchive(
  options: ExtractVerifiedReleaseArchiveOptions,
): Promise<ExtractVerifiedReleaseArchiveResult> {
  const verified = await verifySignedReleaseArtifact(options);
  if (!verified.ok) return verified;
  const extracted = await extractTarGzToEmptyDir(options.archivePath, options.destDir);
  if (!extracted.ok) return { ok: false, code: extracted.code, message: extracted.message };
  const metaRes = await readInstalledReleaseMetadata(options.destDir);
  if (!metaRes.ok) {
    await cleanupExtractedDestination(options.destDir, extracted.createdDest);
    const message = `Extracted archive metadata check failed: ${metaRes.message}`;
    return { ok: false, code: "METADATA_MISMATCH", message };
  }
  const { metadata } = metaRes;
  if (!releaseMetadataMatchesManifest(metadata, verified.manifest, verified.artifact.target)) {
    await cleanupExtractedDestination(options.destDir, extracted.createdDest);
    const message = "Extracted release-metadata.json does not match the signed release manifest.";
    return { ok: false, code: "METADATA_MISMATCH", message };
  }
  return { ...verified, destDir: options.destDir, metadata };
}

function mapVerifyFailure(
  res: {
    readonly code: ExtractArchiveErrorCode;
    readonly message: string;
    readonly installedSeq?: number;
    readonly candidateSeq?: number;
  },
  tr: CliTranslator,
): CliFailure {
  if (res.code === "SEQUENCE_ROLLBACK") {
    const p = { installedSeq: res.installedSeq ?? 0, candidateSeq: res.candidateSeq ?? 0 };
    return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_DOWNGRADE_REFUSED, p, tr);
  }
  const isChecksum =
    res.code === "ARTIFACT_SHA256_MISMATCH" ||
    res.code === "ARTIFACT_SIZE_MISMATCH" ||
    res.code === "MANIFEST_HASH_MISMATCH";
  if (isChecksum) {
    const p = { code: res.code, detail: res.message };
    return buildReleaseFailure(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_CHECKSUM_FAILED, p, tr);
  }
  const key =
    res.code.includes("SIGNATURE") || res.code.includes("KEY")
      ? CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_SIGNATURE_FAILED
      : CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED;
  return buildReleaseFailure(key, { code: res.code, detail: res.message }, tr);
}

function stageFail(
  key: Parameters<typeof buildReleaseFailure>[0],
  params: Parameters<typeof buildReleaseFailure>[1],
  tr: CliTranslator,
): { readonly ok: false; readonly failure: CliFailure } {
  return { ok: false, failure: buildReleaseFailure(key, params, tr) };
}

export async function stageOfficialArchiveCandidate(params: {
  readonly args: ParsedUpgradeCliFlags;
  readonly stagingDir: string;
  readonly installRoot: string;
  readonly currentSeq: number;
  readonly platform: string;
  readonly translator: CliTranslator;
}): Promise<
  | {
      readonly ok: true;
      readonly versionId: string;
      readonly releaseSeq: number;
      readonly buildId: string;
      readonly method: InstallMethod;
    }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const target = resolveReleaseTarget(params.platform, process.arch);
  if (target === null) {
    const p = { platform: params.platform, arch: process.arch };
    return stageFail(CLI_DETAIL_I18N_KEYS.UPGRADE_TARGET_UNSUPPORTED, p, params.translator);
  }
  const files = readManifestAndSignatureFiles(
    params.args.manifest ?? "",
    params.args.signature ?? "",
  );
  if (!files.ok) {
    const p = { code: "READ_FAILED", detail: files.detail };
    return stageFail(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED, p, params.translator);
  }
  const extracted = await extractVerifiedReleaseArchive({
    archivePath: params.args.archive ?? "",
    manifestBytes: files.manifestBytes,
    signatureBytes: files.signatureBytes,
    currentReleaseSeq: params.currentSeq,
    target,
    destDir: params.stagingDir,
    publicKeyPath: join(params.installRoot, "current", "app", RELEASE_PUBLIC_KEY_REPO_PATH),
  });
  if (!extracted.ok) return { ok: false, failure: mapVerifyFailure(extracted, params.translator) };
  const buildId = extracted.metadata.buildId ?? deriveVersionDirBuildId(params.stagingDir);
  if (buildId === null || buildId.trim().length === 0) {
    const detail = "release package missing buildId and board dist/index.html";
    const p = { code: "MISSING_BUILD_ID", detail };
    return stageFail(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_GENERIC_FAILED, p, params.translator);
  }
  return {
    ok: true,
    versionId: extracted.manifest.version,
    releaseSeq: extracted.manifest.releaseSeq,
    buildId,
    method: "official-script",
  };
}

export function checkAdapterProcessAlive(
  adapter: ServicePlatformAdapter,
  pid: number,
): Promise<boolean> {
  const alive =
    adapter.isProcessAlive !== undefined
      ? adapter.isProcessAlive(pid)
      : defaultIsProcessAlive(pid);
  return Promise.resolve(alive);
}

export async function startOrRestartInstalledService(
  ctx: ServiceOpContext,
  options?: { readonly preserveExistingPlist?: boolean },
): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const installed = await ctx.adapter.fileExists(ctx.spec.paths.serviceFile);
  if (ctx.spec.platform === "linux") return installed ? restartLinuxService(ctx) : installLinuxService(ctx);
  return installed ? restartDarwinService(ctx, options) : installDarwinService(ctx);
}

function buildUninspectedServiceOpContext(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly installRoot: string;
  readonly platform: ServicePlatform;
  readonly identity: ServiceIdentity;
  readonly rt: ResolvedRuntimePaths;
  readonly portOverride?: number;
  readonly fallbackPort?: number;
  readonly timeoutMs?: number;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
}): ServiceOpContext {
  const paths = resolveServiceFiles({
    platform: params.platform,
    homeDir: params.homeDir,
    env: params.env,
    stateDir: params.rt.stateDir,
    identity: params.identity,
  });
  const managed = resolveManagedInstallPaths(params.installRoot);
  const environment = buildServiceEnvironment({
    platform: params.platform,
    env: { ...params.env, [ORCA_INSTALL_ROOT_ENV]: params.installRoot },
    homeDir: params.homeDir,
    nodePath: managed.nodePath,
    ...(params.rt.orcaHomeRoot !== null ? { orcaHome: params.rt.orcaHomeRoot } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
  });
  const initPort = params.portOverride ?? params.fallbackPort ?? params.rt.defaultPort;
  return {
    spec: {
      platform: params.platform,
      identity: params.identity,
      paths,
      nodePath: managed.nodePath,
      serverEntryPath: managed.serverEntryPath,
      environment,
    },
    homeDir: params.homeDir,
    baseUrl: `http://${LOOPBACK_HOST}:${String(initPort)}`,
    port: initPort,
    logDir: params.rt.logDir,
    explicitPortOverride: params.portOverride !== undefined,
    timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS,
    adapter: params.adapter,
    translator: params.translator,
  };
}

export async function buildReleaseServiceOpContext(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly installRoot: string;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: number;
  readonly fallbackPort?: number;
  readonly timeoutMs?: number;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
}): Promise<
  | { readonly ok: true; readonly opCtx: ServiceOpContext; readonly platform: ServicePlatform; readonly serviceStateDir: string | null }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const platform = normalizeServicePlatform(params.adapter.platform);
  if (platform === null) {
    const failure = buildReleaseFailure(
      CLI_DETAIL_I18N_KEYS.SERVICE_UNSUPPORTED_PLATFORM,
      { platform: params.adapter.platform },
      params.translator,
    );
    return { ok: false, failure };
  }
  const rt = resolveRuntimePaths({
    env: params.env,
    homeDir: params.homeDir,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
  });
  const idRes = resolveServiceIdentity({
    isolated: rt.isolated,
    ...(rt.orcaHomeRoot !== null ? { orcaHome: rt.orcaHomeRoot } : {}),
  });
  if (!idRes.ok) {
    const failure = buildReleaseFailure(
      CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_INVALID_SERVICE_ID,
      { name: idRes.invalidName },
      params.translator,
    );
    return { ok: false, failure };
  }
  const baseCtx = buildUninspectedServiceOpContext({ ...params, platform, identity: idRes.identity, rt });
  const inspected = await inspectInstalledServiceRuntime(baseCtx);
  const opCtx =
    inspected.installed && !baseCtx.explicitPortOverride
      ? { ...baseCtx, port: inspected.port, baseUrl: inspected.baseUrl, logDir: inspected.logDir }
      : baseCtx;
  return { ok: true, opCtx, platform, serviceStateDir: inspected.stateDir };
}
