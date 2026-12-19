import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  deriveBoardBuildId,
  extractBoardScriptPaths,
  parseJson,
  type InstalledReleaseMetadata,
  type ReleaseArtifactEntry,
  type ReleaseTarget,
} from "@orca-board/contract";
import {
  SUPPORTED_SQLITE_SCHEMA_VERSION,
  computeFileSha256AndSize,
} from "@orca-board/host-runtime";
import { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";
import {
  probeServerHealth,
  type ServicePlatformAdapter,
} from "../system-service/service-platform.ts";
import {
  hexDigestsEqual,
  verifySignedReleaseManifest,
  type ReleaseVerificationFailure,
  type VerifiedReleaseManifestResult,
  type VerifySignedReleaseManifestOptions,
} from "./verify.ts";

const ReleaseMetaBuildSchema = z.looseObject({ buildId: z.string().min(1).optional() });
const UserVersionRowSchema = z.object({ user_version: z.number().int().nonnegative() });
const QuickCheckRowSchema = z.object({ quick_check: z.string() });

export interface VerifiedReleaseArtifactResult extends VerifiedReleaseManifestResult {
  readonly artifact: ReleaseArtifactEntry;
}

export type VerifyReleaseArtifactResult =
  | VerifiedReleaseArtifactResult
  | ReleaseVerificationFailure;

export interface VerifySignedReleaseArtifactOptions extends VerifySignedReleaseManifestOptions {
  readonly target: ReleaseTarget;
  readonly archivePath: string;
}

export type ReadInstalledMetadataResult =
  | { readonly ok: true; readonly metadata: InstalledReleaseMetadata }
  | {
      readonly ok: false;
      readonly code: "METADATA_MISSING" | "METADATA_INVALID";
      readonly message: string;
    };

export function buildReleaseFailure(
  detailKey: (typeof CLI_DETAIL_I18N_KEYS)[keyof typeof CLI_DETAIL_I18N_KEYS],
  params: Readonly<Record<string, string | number | boolean>>,
  translator: CliTranslator,
  code: "INVALID_INPUT" | "INTERNAL_ERROR" | "BACKEND_UNAVAILABLE" = "INVALID_INPUT",
): CliFailure {
  return buildCliFailure({
    code,
    params,
    retryable: false,
    aiHint: code === "INVALID_INPUT" ? "fix_input" : "request_owner_action",
    detailKey,
    translator,
  });
}

export async function verifySignedReleaseArtifact(
  options: VerifySignedReleaseArtifactOptions,
): Promise<VerifyReleaseArtifactResult> {
  const verified = await verifySignedReleaseManifest(options);
  if (!verified.ok) return verified;
  const artifact = verified.manifest.artifacts.find((entry) => entry.target === options.target);
  if (artifact === undefined) {
    return {
      ok: false,
      code: "TARGET_NOT_FOUND",
      message: `Release manifest does not contain target "${options.target}".`,
    };
  }
  let actual: { readonly sha256: string; readonly sizeBytes: number };
  try {
    actual = await computeFileSha256AndSize(options.archivePath);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "ARTIFACT_UNREADABLE",
      message: `Unable to read release archive ${options.archivePath}: ${detail}`,
    };
  }
  if (actual.sizeBytes !== artifact.sizeBytes) {
    const exp = String(artifact.sizeBytes);
    const got = String(actual.sizeBytes);
    return {
      ok: false,
      code: "ARTIFACT_SIZE_MISMATCH",
      message: `Release archive size mismatch: expected ${exp} bytes, got ${got}.`,
    };
  }
  if (!hexDigestsEqual(actual.sha256, artifact.sha256)) {
    return {
      ok: false,
      code: "ARTIFACT_SHA256_MISMATCH",
      message: `Release archive SHA-256 mismatch for ${artifact.filename}.`,
    };
  }
  return { ...verified, artifact };
}

export async function readInstalledReleaseMetadata(
  versionRootDir: string,
): Promise<ReadInstalledMetadataResult> {
  const metadataPath = join(versionRootDir, RELEASE_METADATA_FILENAME);
  let raw: string;
  try {
    raw = await readFile(metadataPath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return {
        ok: false,
        code: "METADATA_MISSING",
        message: `Installed release metadata not found at ${metadataPath}.`,
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "METADATA_INVALID",
      message: `Failed to read installed release metadata at ${metadataPath}: ${detail}`,
    };
  }
  try {
    return { ok: true, metadata: parseJson(raw, InstalledReleaseMetadataSchema) };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "METADATA_INVALID",
      message: `Installed release metadata at ${metadataPath} is invalid: ${detail}`,
    };
  }
}

export function deriveVersionDirBuildId(versionDir: string): string | null {
  const metaPath = join(versionDir, RELEASE_METADATA_FILENAME);
  if (existsSync(metaPath)) {
    try {
      const metaBuildId = parseJson(readFileSync(metaPath, "utf8"), ReleaseMetaBuildSchema).buildId;
      if (metaBuildId !== undefined && metaBuildId.trim().length > 0) return metaBuildId;
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
    }
  }
  const boardDistDir = join(versionDir, "app", "apps", "board", "dist");
  const indexPath = join(boardDistDir, "index.html");
  if (!existsSync(indexPath)) return null;
  const indexHtml = readFileSync(indexPath, "utf8");
  if (indexHtml.trim().length === 0) return null;
  const scriptContents: string[] = [];
  for (const relScriptPath of extractBoardScriptPaths(indexHtml)) {
    const fullScriptPath = join(boardDistDir, relScriptPath.slice(1));
    if (existsSync(fullScriptPath)) scriptContents.push(readFileSync(fullScriptPath, "utf8"));
  }
  return deriveBoardBuildId(indexHtml, scriptContents);
}

export function exportReadOnlySqliteVacuum(srcDbFile: string, destFile: string): void {
  const target = existsSync(`${srcDbFile}-wal`)
    ? srcDbFile
    : `${pathToFileURL(srcDbFile).href}?immutable=1`;
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${destFile.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

export function checkSqliteCopyInProcess(
  copyPath: string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const copyDb = new DatabaseSync(copyPath);
  try {
    const qc = QuickCheckRowSchema.parse(copyDb.prepare("PRAGMA quick_check").get()).quick_check;
    if (qc !== "ok") return { ok: false, detail: `quick_check=${qc}` };
    const uv = UserVersionRowSchema.parse(copyDb.prepare("PRAGMA user_version").get()).user_version;
    if (uv > SUPPORTED_SQLITE_SCHEMA_VERSION) {
      return { ok: false, detail: `user_version ${String(uv)} > ${String(SUPPORTED_SQLITE_SCHEMA_VERSION)}` };
    }
    copyDb.exec(`BEGIN IMMEDIATE; PRAGMA user_version = ${String(SUPPORTED_SQLITE_SCHEMA_VERSION)}; ROLLBACK;`);
    return { ok: true };
  } finally {
    copyDb.close();
  }
}

async function verifyLiveBoardEntry(
  baseUrl: string,
  versionDir: string,
  adapter: ServicePlatformAdapter,
  tr: CliTranslator,
): Promise<string | null> {
  const boardDistDir = join(versionDir, "app", "apps", "board", "dist");
  const diskIndex = join(boardDistDir, "index.html");
  if (!existsSync(diskIndex)) return tr(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_BOARD_INDEX_MISSING);
  const expectedScripts = extractBoardScriptPaths(readFileSync(diskIndex, "utf8"));
  try {
    const req = new Request(`${baseUrl}/`, { method: "GET", signal: AbortSignal.timeout(3_000) });
    const res = await adapter.fetchImpl(req);
    const liveScripts = res.status === 200 ? extractBoardScriptPaths(await res.text()) : [];
    const scriptsExist = liveScripts.every((rel) => existsSync(join(boardDistDir, rel.slice(1))));
    if (res.status !== 200 || liveScripts.join("\0") !== expectedScripts.join("\0") || !scriptsExist) {
      const liveText = liveScripts.length > 0 ? liveScripts.join(",") : `HTTP ${String(res.status)}`;
      const expText = expectedScripts.length > 0 ? expectedScripts.join(",") : "inline";
      return tr(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_BOARD_ENTRY_MISMATCH, {
        detail: `${liveText} !== ${expText}`,
      });
    }
    return null;
  } catch (err: unknown) {
    return tr(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_BOARD_ENTRY_MISMATCH, {
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function verifyRunningVersionThreePoint(params: {
  readonly baseUrl: string;
  readonly adapter: ServicePlatformAdapter;
  readonly versionDir: string;
  readonly expectedVersion: string;
  readonly expectedBuildId: string;
  readonly expectedReleaseSeq: number | null;
  readonly previousPid: number | null;
  readonly checkPidChanged: boolean;
  readonly translator: CliTranslator;
}): Promise<{ readonly ok: true; readonly pid: number } | { readonly ok: false; readonly reason: string }> {
  const health = await probeServerHealth(params.baseUrl, params.adapter.fetchImpl);
  if (!health.ok || health.shuttingDown) {
    return { ok: false, reason: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_ADOPT_REASON_SERVICE_NOT_READY) };
  }
  if (health.pid === null || health.pid <= 0) {
    return { ok: false, reason: params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_PID_MISSING) };
  }
  if (params.checkPidChanged && params.previousPid !== null && health.pid === params.previousPid) {
    return {
      ok: false,
      reason: params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_PID_UNCHANGED, { pid: health.pid }),
    };
  }
  const [actualBuild, actualVer] = [health.buildId ?? "", health.releaseVersion ?? ""];
  const seqOk =
    params.expectedReleaseSeq === null
      ? health.releaseSeq === null || health.releaseSeq === undefined
      : health.releaseSeq === params.expectedReleaseSeq;
  const healthBad =
    actualBuild.length === 0 ||
    actualBuild !== params.expectedBuildId ||
    actualVer !== params.expectedVersion ||
    !seqOk;
  if (healthBad) {
    return {
      ok: false,
      reason: params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_VERIFY_REASON_HEALTH_MISMATCH, {
        expectedVersion: params.expectedVersion,
        expectedBuildId: params.expectedBuildId,
        actualVersion: actualVer.length > 0 ? actualVer : "none",
        actualBuildId: actualBuild.length > 0 ? actualBuild : "none",
      }),
    };
  }
  const entryErr = await verifyLiveBoardEntry(params.baseUrl, params.versionDir, params.adapter, params.translator);
  return entryErr !== null ? { ok: false, reason: entryErr } : { ok: true, pid: health.pid };
}
