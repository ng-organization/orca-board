import {
  CONTRACT_VERSION,
  InstalledReleaseVersionSchema,
  ReleaseBuildIdSchema,
  ReleaseSeqSchema,
  deriveBoardBuildId,
  extractBoardScriptPaths,
  type HealthBuildMetadata,
  type TailscaleHostStatus,
} from "@orca-board/contract";

interface BoardStaticAssetLike {
  readonly body: Uint8Array;
}

type BoardStaticAssetLookup = (
  pathname: string,
) => BoardStaticAssetLike | null;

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
  for (const scriptPath of extractBoardScriptPaths(indexHtml)) {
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
    rawVersion !== null &&
    InstalledReleaseVersionSchema.safeParse(rawVersion).success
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
