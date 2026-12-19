import { expect, it } from "vitest";
import {
  InstalledReleaseMetadataSchema,
  MAX_RELEASE_SEQ,
  RELEASE_SIGNING_DOMAIN,
  RELEASE_TARGETS,
  ReleaseManifestSchema,
  ReleaseSignatureFileSchema,
  buildReleaseSigningPayload,
  formatReleaseArchiveFilename,
  formatReleaseChecksums,
  parseReleaseTagToVersion,
  resolveReleaseTarget,
  serializeReleaseManifest,
  serializeReleaseSignatureFile,
  type ReleaseManifest,
} from "../index.ts";

function makeSampleManifest(overrides?: Partial<ReleaseManifest>): ReleaseManifest {
  const version = overrides?.version ?? "0.1.0";
  const nodeVersion = overrides?.nodeVersion ?? "26.13.1";
  return {
    schemaVersion: 1,
    version,
    releaseSeq: 1,
    tag: `v${version}`,
    commitSha: "a".repeat(40),
    publishedAt: "2026-12-07T08:00:00.000Z",
    nodeVersion,
    artifacts: RELEASE_TARGETS.map((target, idx) => ({
      target,
      filename: formatReleaseArchiveFilename(version, target),
      sha256: String(idx + 1).repeat(64),
      sizeBytes: 1024 + idx,
      nodeVersion,
    })),
    ...overrides,
  };
}

it("validates a complete 4-target manifest and produces canonical JSON independent of artifact order", () => {
  const manifest = makeSampleManifest();
  const reversed = makeSampleManifest({
    artifacts: [...manifest.artifacts].reverse(),
  });
  expect(ReleaseManifestSchema.parse(manifest)).toEqual(manifest);
  const serializedA = serializeReleaseManifest(manifest);
  const serializedB = serializeReleaseManifest(reversed);
  expect(serializedA).toBe(serializedB);
  expect(serializedA.endsWith("\n")).toBe(true);
  expect(buildReleaseSigningPayload(serializedA)).toBe(
    `${RELEASE_SIGNING_DOMAIN}\n${serializedA}`,
  );
});

it("rejects mismatched tag, duplicate/missing target, wrong filename, or non-positive releaseSeq", () => {
  const badTag = makeSampleManifest({ tag: "v0.2.0" });
  expect(ReleaseManifestSchema.safeParse(badTag).success).toBe(false);

  const zeroSeq = makeSampleManifest({ releaseSeq: 0 });
  expect(ReleaseManifestSchema.safeParse(zeroSeq).success).toBe(false);

  const overflowSeq = makeSampleManifest({ releaseSeq: MAX_RELEASE_SEQ + 1 });
  expect(ReleaseManifestSchema.safeParse(overflowSeq).success).toBe(false);

  const base = makeSampleManifest();
  const [first, , third, fourth] = base.artifacts;
  if (first === undefined || third === undefined || fourth === undefined) {
    throw new Error("Expected 4 sample artifacts");
  }
  const dupTarget = makeSampleManifest({
    artifacts: [first, first, third, fourth],
  });
  expect(ReleaseManifestSchema.safeParse(dupTarget).success).toBe(false);

  const badFilename = makeSampleManifest({
    artifacts: base.artifacts.map((entry, idx) =>
      idx === 0 ? { ...entry, filename: "wrong-name.tar.gz" } : entry,
    ),
  });
  expect(ReleaseManifestSchema.safeParse(badFilename).success).toBe(false);

  const badNodeVersion = makeSampleManifest({
    artifacts: base.artifacts.map((entry, idx) =>
      idx === 1 ? { ...entry, nodeVersion: "26.12.0" } : entry,
    ),
  });
  expect(ReleaseManifestSchema.safeParse(badNodeVersion).success).toBe(false);
});

it("formats sorted SHA256SUMS.txt and validates signature & installed metadata schemas", () => {
  const manifest = makeSampleManifest();
  const checksums = formatReleaseChecksums(manifest);
  expect(checksums).toBe(
    [
      `${"3".repeat(64)}  orca-board-v0.1.0-darwin-arm64.tar.gz`,
      `${"4".repeat(64)}  orca-board-v0.1.0-darwin-x64.tar.gz`,
      `${"2".repeat(64)}  orca-board-v0.1.0-linux-arm64.tar.gz`,
      `${"1".repeat(64)}  orca-board-v0.1.0-linux-x64.tar.gz`,
    ].join("\n") + "\n",
  );

  const sig = {
    schemaVersion: 1 as const,
    algorithm: "ed25519" as const,
    keyFingerprint: "b".repeat(64),
    manifestSha256: "c".repeat(64),
    signatureBase64: `${"A".repeat(86)}==`,
    signedAt: "2026-12-07T08:05:00.000Z",
  };
  expect(ReleaseSignatureFileSchema.parse(sig)).toEqual(sig);
  expect(serializeReleaseSignatureFile(sig).endsWith("\n")).toBe(true);
  expect(
    ReleaseSignatureFileSchema.safeParse({ ...sig, signatureBase64: "short==" }).success,
  ).toBe(false);

  expect(
    InstalledReleaseMetadataSchema.safeParse({
      schemaVersion: 1,
      version: "0.1.0",
      releaseSeq: 1,
      tag: "v0.1.0",
      commitSha: "d".repeat(40),
      target: "linux-x64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T08:00:00.000Z",
    }).success,
  ).toBe(true);
  expect(
    InstalledReleaseMetadataSchema.safeParse({
      schemaVersion: 1,
      version: "0.1.0",
      tag: "v0.1.0",
      commitSha: "d".repeat(40),
      target: "linux-x64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T08:00:00.000Z",
    }).success,
  ).toBe(false);
  expect(
    InstalledReleaseMetadataSchema.safeParse({
      schemaVersion: 1,
      version: "0.1.0",
      releaseSeq: 1,
      tag: "v0.2.0",
      commitSha: "d".repeat(40),
      target: "linux-x64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T08:00:00.000Z",
    }).success,
  ).toBe(false);
});

it("parses release tags and resolves supported OS/arch targets", () => {
  expect(parseReleaseTagToVersion("v1.2.3")).toBe("1.2.3");
  expect(parseReleaseTagToVersion("v0.1.0")).toBe("0.1.0");
  expect(parseReleaseTagToVersion("0.1.0")).toBeNull();
  expect(parseReleaseTagToVersion("v01.2.3")).toBeNull();
  expect(parseReleaseTagToVersion("v1.2.3-beta.1")).toBeNull();

  expect(resolveReleaseTarget("linux", "x64")).toBe("linux-x64");
  expect(resolveReleaseTarget("linux", "arm64")).toBe("linux-arm64");
  expect(resolveReleaseTarget("darwin", "arm64")).toBe("darwin-arm64");
  expect(resolveReleaseTarget("darwin", "x64")).toBe("darwin-x64");
  expect(resolveReleaseTarget("win32", "x64")).toBeNull();
  expect(resolveReleaseTarget("linux", "ia32")).toBeNull();
});

it("accepts checkout release metadata with null releaseSeq and non-empty buildId while rejecting missing buildId or official null releaseSeq", () => {
  const base = {
    schemaVersion: 1,
    version: "checkout-0123456789ab",
    releaseSeq: null,
    commitSha: "c".repeat(40),
    target: "linux-x64",
    nodeVersion: "26.13.1",
    builtAt: "2026-12-19T00:00:00.000Z",
    buildId: "build-877-checkout",
  };
  expect(InstalledReleaseMetadataSchema.safeParse(base).success).toBe(true);
  expect(InstalledReleaseMetadataSchema.safeParse({ ...base, tag: null }).success).toBe(true);
  expect(
    InstalledReleaseMetadataSchema.safeParse({ ...base, tag: "checkout-0123456789ab" }).success,
  ).toBe(true);
  expect(
    InstalledReleaseMetadataSchema.safeParse({ ...base, tag: "checkout-abcdef123456" }).success,
  ).toBe(false);
  expect(InstalledReleaseMetadataSchema.safeParse({ ...base, buildId: "" }).success).toBe(false);
  const withoutBuildId: Record<string, unknown> = { ...base };
  delete withoutBuildId["buildId"];
  expect(InstalledReleaseMetadataSchema.safeParse(withoutBuildId).success).toBe(false);
  expect(
    InstalledReleaseMetadataSchema.safeParse({
      schemaVersion: 1,
      version: "0.10.0",
      releaseSeq: null,
      tag: "v0.10.0",
      commitSha: "b".repeat(40),
      target: "linux-x64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-19T00:00:00.000Z",
      buildId: "build-877-new",
    }).success,
  ).toBe(false);
});
