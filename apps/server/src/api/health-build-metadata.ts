import {
  CONTRACT_VERSION,
  ReleaseBuildIdSchema,
  ReleaseSeqSchema,
  ReleaseVersionSchema,
  deriveBoardBuildId,
  type HealthBuildMetadata,
  type TailscaleHostStatus,
} from "@orca-board/contract";

interface BoardStaticAssetLike {
  readonly body: Uint8Array;
}

type BoardStaticAssetLookup = (
  pathname: string,
) => BoardStaticAssetLike | null;

const SCRIPT_TAG_RE = /<script\b([^>]*)>/giu;
const SCRIPT_SRC_ATTR_RE =
  /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/iu;

function normalizeLocalAssetPath(rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (trimmed.length === 0 || trimmed.startsWith("//")) return null;
  const withoutHash = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutHash.split("?", 1)[0] ?? "";
  if (withoutQuery.startsWith("/")) {
    return withoutQuery.length > 1 ? withoutQuery : null;
  }
  if (withoutQuery.startsWith("./")) {
    return withoutQuery.length > 2 ? `/${withoutQuery.slice(2)}` : null;
  }
  return null;
}

function extractLocalScriptPaths(indexHtml: string): readonly string[] {
  const paths = new Set<string>();
  for (const tagMatch of indexHtml.matchAll(SCRIPT_TAG_RE)) {
    const attrs = tagMatch[1] ?? "";
    const srcMatch = SCRIPT_SRC_ATTR_RE.exec(attrs);
    const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (rawSrc === undefined) continue;
    const normalized = normalizeLocalAssetPath(rawSrc);
    if (normalized !== null) {
      paths.add(normalized);
    }
  }
  return [...paths].sort();
}

function deriveBoardDistBuildId(
  readAsset: BoardStaticAssetLookup | undefined,
): string | null {
  if (readAsset === undefined) return null;
  const indexAsset = readAsset("/index.html") ?? readAsset("/");
  if (indexAsset === null) return null;
  const decoder = new TextDecoder();
  const indexHtml = decoder.decode(indexAsset.body);
  if (indexHtml.trim().length === 0) return null;
  const scriptContents: string[] = [];
  for (const scriptPath of extractLocalScriptPaths(indexHtml)) {
    const scriptAsset = readAsset(scriptPath);
    if (scriptAsset !== null) {
      scriptContents.push(decoder.decode(scriptAsset.body));
    }
  }
  return deriveBoardBuildId(indexHtml, scriptContents);
}

export function resolveHealthBuildMetadata(
  provided: HealthBuildMetadata | undefined,
  readAsset: BoardStaticAssetLookup | undefined,
): HealthBuildMetadata {
  const rawBuildId = provided?.buildId ?? null;
  const buildId =
    rawBuildId !== null && ReleaseBuildIdSchema.safeParse(rawBuildId).success
      ? rawBuildId
      : deriveBoardDistBuildId(readAsset);
  const rawVersion = provided?.releaseVersion ?? null;
  const releaseVersion =
    rawVersion !== null && ReleaseVersionSchema.safeParse(rawVersion).success
      ? rawVersion
      : null;
  const rawSeq = provided?.releaseSeq ?? null;
  const releaseSeq =
    rawSeq !== null && ReleaseSeqSchema.safeParse(rawSeq).success
      ? rawSeq
      : null;
  return { buildId, releaseVersion, releaseSeq };
}

export function buildHealthPayload(params: {
  readonly shuttingDown: boolean;
  readonly pid: number;
  readonly startedAt: string;
  readonly buildMetadata: HealthBuildMetadata;
  readonly getTailscaleHostStatus: (() => TailscaleHostStatus) | undefined;
}): Record<string, unknown> {
  return {
    ok: !params.shuttingDown,
    shuttingDown: params.shuttingDown,
    contractVersion: CONTRACT_VERSION,
    pid: params.pid,
    startedAt: params.startedAt,
    buildId: params.buildMetadata.buildId,
    releaseVersion: params.buildMetadata.releaseVersion,
    releaseSeq: params.buildMetadata.releaseSeq,
    ...(params.getTailscaleHostStatus !== undefined
      ? { tailscaleHost: params.getTailscaleHostStatus() }
      : {}),
  };
}
