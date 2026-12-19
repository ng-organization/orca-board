import { existsSync } from "node:fs";
import { join } from "node:path";
import { normalizeToolVersion } from "../release/dependency-checks.ts";

const SEMVER_CORE_RE = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;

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
    if (SEMVER_CORE_RE.test(norm)) {
      return norm;
    }
  }
  const nodeBin = join(versionDir, "bin", "node");
  if (existsSync(nodeBin)) {
    const probed = await runCommand(nodeBin, ["--version"], 5_000);
    const ok = probed.spawnErrorCode === null && !probed.timedOut && probed.exitCode === 0;
    if (ok) {
      const norm = normalizeToolVersion(probed.stdout);
      if (SEMVER_CORE_RE.test(norm)) {
        return norm;
      }
    }
  }
  return normalizeToolVersion(process.versions.node);
}

export async function isMatchingCheckoutMetadataJson(
  rawJson: string,
  expected: { readonly versionId: string; readonly commitSha: string },
): Promise<boolean> {
  const [{ InstalledReleaseMetadataSchema, parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const parsed = InstalledReleaseMetadataSchema.safeParse(parseJson(rawJson, z.unknown()));
  return (
    parsed.success &&
    parsed.data.releaseSeq === null &&
    parsed.data.version === expected.versionId &&
    parsed.data.commitSha === expected.commitSha &&
    Boolean(parsed.data.buildId)
  );
}
