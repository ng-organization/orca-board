import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  parseJson,
  type HealthBuildMetadata,
} from "@orca-board/contract";

interface ReleaseMetadataLogger {
  warn(event: string, fields?: Record<string, unknown>): void;
}

const EMPTY_BUILD_METADATA: HealthBuildMetadata = {
  buildId: null,
  releaseVersion: null,
  releaseSeq: null,
};

type MetadataReadResult =
  | { readonly found: false }
  | { readonly found: true; readonly raw: string }
  | { readonly found: true; readonly error: true };

function readMetadataFileIfExists(filePath: string): MetadataReadResult {
  try {
    return { found: true, raw: readFileSync(filePath, "utf8") };
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return { found: false };
    }
    return { found: true, error: true };
  }
}

export function loadInstalledReleaseMetadata(
  appRootDir: string,
  logger?: ReleaseMetadataLogger,
): HealthBuildMetadata {
  const candidates = [
    join(appRootDir, RELEASE_METADATA_FILENAME),
    join(dirname(appRootDir), RELEASE_METADATA_FILENAME),
  ];
  for (const candidate of candidates) {
    const readResult = readMetadataFileIfExists(candidate);
    if (!readResult.found) continue;
    if ("error" in readResult) {
      logger?.warn("release_metadata_unreadable", { reason: "read_error" });
      return EMPTY_BUILD_METADATA;
    }
    try {
      const metadata = parseJson(readResult.raw, InstalledReleaseMetadataSchema);
      return {
        buildId: metadata.buildId ?? null,
        releaseVersion: metadata.version,
        releaseSeq: metadata.releaseSeq,
      };
    } catch (err: unknown) {
      const reason =
        err instanceof SyntaxError ? "invalid_json" : "schema_validation_failed";
      logger?.warn("release_metadata_invalid", { reason });
      return EMPTY_BUILD_METADATA;
    }
  }
  return EMPTY_BUILD_METADATA;
}
