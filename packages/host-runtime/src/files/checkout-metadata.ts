import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  InstalledReleaseMetadataSchema,
  ReleaseVersionSchema,
  parseJson,
} from "@orca-board/contract";
import { z } from "zod";
import { normalizeToolVersion } from "../release/dependency-checks.ts";

export interface CheckoutNodeProbeResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode: string | null;
}

export async function probeBundledNodeVersion(
  versionDir: string,
  existingNodeVer: string | undefined,
  runCommand: (
    bin: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<CheckoutNodeProbeResult>,
): Promise<string> {
  if (existingNodeVer !== undefined) {
    const norm = normalizeToolVersion(existingNodeVer);
    if (ReleaseVersionSchema.safeParse(norm).success) {
      return norm;
    }
  }
  const nodeBin = join(versionDir, "bin", "node");
  if (existsSync(nodeBin)) {
    const probed = await runCommand(nodeBin, ["--version"], 5_000);
    const ok = probed.spawnErrorCode === null && !probed.timedOut && probed.exitCode === 0;
    if (ok) {
      const norm = normalizeToolVersion(probed.stdout);
      if (ReleaseVersionSchema.safeParse(norm).success) {
        return norm;
      }
    }
  }
  return normalizeToolVersion(process.versions.node);
}

export function isMatchingCheckoutMetadataJson(
  rawJson: string,
  expected: { readonly versionId: string; readonly commitSha: string },
): boolean {
  const parsed = InstalledReleaseMetadataSchema.safeParse(parseJson(rawJson, z.unknown()));
  return (
    parsed.success &&
    parsed.data.releaseSeq === null &&
    parsed.data.version === expected.versionId &&
    parsed.data.commitSha === expected.commitSha &&
    Boolean(parsed.data.buildId)
  );
}
