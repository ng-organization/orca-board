import { z } from "zod";
import { GitCommitShaSchema, Sha256HexSchema } from "../shared/collaboration-identifiers.ts";
import { sha256Hex } from "../shared/sha256.ts";
import {
  CheckoutReleaseVersionSchema,
  formatCheckoutTagMismatch,
  isValidCheckoutMetadataTag,
} from "./release-checkout.ts";

export { CheckoutReleaseVersionSchema };

export const RELEASE_TARGETS = [
  "linux-x64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-x64",
] as const;

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1 as const;
export const RELEASE_SIGNATURE_SCHEMA_VERSION = 1 as const;
export const RELEASE_METADATA_SCHEMA_VERSION = 1 as const;
export const MAX_RELEASE_SEQ = 1_000_000_000;
export const RELEASE_SIGNING_DOMAIN = "orca-board-release-manifest-v1";
export const RELEASE_MANIFEST_FILENAME = "release-manifest.json";
export const RELEASE_SIGNATURE_FILENAME = "release-manifest.sig.json";
export const RELEASE_CHECKSUMS_FILENAME = "SHA256SUMS.txt";
export const RELEASE_METADATA_FILENAME = "release-metadata.json";
export const RELEASE_PUBLIC_KEY_REPO_PATH =
  "apps/cli/src/release/release-signing.pub.pem";
export const RELEASE_REPOSITORY = "ng-organization/orca-board";

const SEMVER_CORE_RE =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;
const RELEASE_TAG_RE =
  /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;
const RELEASE_BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/u;
const ED25519_SIG_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/u;

export const ReleaseTargetSchema = z.enum(RELEASE_TARGETS);
export const ReleaseVersionSchema = z.string().regex(SEMVER_CORE_RE);
export const InstalledReleaseVersionSchema = z.union([
  ReleaseVersionSchema,
  CheckoutReleaseVersionSchema,
]);
export const ReleaseTagSchema = z.string().regex(RELEASE_TAG_RE);
export const ReleaseSeqSchema = z.number().int().min(1).max(MAX_RELEASE_SEQ);
export const ReleaseBuildIdSchema = z.string().regex(RELEASE_BUILD_ID_RE);
export const Ed25519SignatureBase64Schema = z
  .string()
  .regex(ED25519_SIG_BASE64_RE);

export interface HealthBuildMetadata {
  readonly buildId: string | null;
  readonly releaseVersion: string | null;
  readonly releaseSeq: number | null;
}

const BOARD_SCRIPT_TAG_RE = /<script\b([^>]*)>/giu;
const BOARD_SCRIPT_SRC_ATTR_RE =
  /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/iu;

function normalizeLocalBoardAssetPath(rawSrc: string): string | null {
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

export function extractBoardScriptPaths(indexHtml: string): readonly string[] {
  const paths = new Set<string>();
  for (const tagMatch of indexHtml.matchAll(BOARD_SCRIPT_TAG_RE)) {
    const attrs = tagMatch[1] ?? "";
    const srcMatch = BOARD_SCRIPT_SRC_ATTR_RE.exec(attrs);
    const rawSrc = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (rawSrc === undefined) continue;
    const normalized = normalizeLocalBoardAssetPath(rawSrc);
    if (normalized !== null) {
      paths.add(normalized);
    }
  }
  return [...paths].sort();
}

export function deriveBoardBuildId(
  indexHtml: string,
  entryScriptContents: readonly string[] = [],
): string | null {
  if (indexHtml.trim().length === 0) return null;
  const material = [indexHtml, ...entryScriptContents].join("\0");
  return `dist-${sha256Hex(material).slice(0, 12)}`;
}

export const ReleaseArtifactEntrySchema = z.strictObject({
  target: ReleaseTargetSchema,
  filename: z.string().min(1),
  sha256: Sha256HexSchema,
  sizeBytes: z.number().int().positive(),
  nodeVersion: ReleaseVersionSchema,
});

export type ReleaseArtifactEntry = z.infer<typeof ReleaseArtifactEntrySchema>;

export function formatReleaseArchiveFilename(
  version: string,
  target: ReleaseTarget,
): string {
  const validVersion = ReleaseVersionSchema.parse(version);
  return `orca-board-v${validVersion}-${target}.tar.gz`;
}

function validateManifestArtifacts(
  version: string,
  nodeVersion: string,
  artifacts: readonly ReleaseArtifactEntry[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<ReleaseTarget>();
  for (const [index, entry] of artifacts.entries()) {
    if (seen.has(entry.target)) {
      ctx.addIssue({
        code: "custom",
        path: ["artifacts", index, "target"],
        message: `Duplicate release target "${entry.target}".`,
      });
    }
    seen.add(entry.target);
    const expectedFilename = formatReleaseArchiveFilename(version, entry.target);
    if (entry.filename !== expectedFilename) {
      ctx.addIssue({
        code: "custom",
        path: ["artifacts", index, "filename"],
        message: `Expected archive filename "${expectedFilename}", got "${entry.filename}".`,
      });
    }
    if (entry.nodeVersion !== nodeVersion) {
      ctx.addIssue({
        code: "custom",
        path: ["artifacts", index, "nodeVersion"],
        message: `Artifact nodeVersion "${entry.nodeVersion}" does not match manifest nodeVersion "${nodeVersion}".`,
      });
    }
  }
  for (const required of RELEASE_TARGETS) {
    if (!seen.has(required)) {
      ctx.addIssue({
        code: "custom",
        path: ["artifacts"],
        message: `Missing required release target "${required}".`,
      });
    }
  }
}

export const ReleaseManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(RELEASE_MANIFEST_SCHEMA_VERSION),
    version: ReleaseVersionSchema,
    releaseSeq: ReleaseSeqSchema,
    tag: ReleaseTagSchema,
    commitSha: GitCommitShaSchema,
    publishedAt: z.iso.datetime(),
    nodeVersion: ReleaseVersionSchema,
    artifacts: z.array(ReleaseArtifactEntrySchema).length(RELEASE_TARGETS.length),
  })
  .superRefine((data, ctx) => {
    const expectedTag = `v${data.version}`;
    if (data.tag !== expectedTag) {
      ctx.addIssue({
        code: "custom",
        path: ["tag"],
        message: `Release tag "${data.tag}" must match "v${data.version}".`,
      });
    }
    validateManifestArtifacts(data.version, data.nodeVersion, data.artifacts, ctx);
  });

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const ReleaseSignatureFileSchema = z.strictObject({
  schemaVersion: z.literal(RELEASE_SIGNATURE_SCHEMA_VERSION),
  algorithm: z.literal("ed25519"),
  keyFingerprint: Sha256HexSchema,
  manifestSha256: Sha256HexSchema,
  signatureBase64: Ed25519SignatureBase64Schema,
  signedAt: z.iso.datetime(),
});

export type ReleaseSignatureFile = z.infer<typeof ReleaseSignatureFileSchema>;

const OfficialInstalledReleaseMetadataSchema = z
  .strictObject({
    schemaVersion: z.literal(RELEASE_METADATA_SCHEMA_VERSION),
    version: ReleaseVersionSchema,
    releaseSeq: ReleaseSeqSchema,
    tag: ReleaseTagSchema,
    commitSha: GitCommitShaSchema,
    target: ReleaseTargetSchema,
    nodeVersion: ReleaseVersionSchema,
    builtAt: z.iso.datetime(),
    buildId: ReleaseBuildIdSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const expectedTag = `v${data.version}`;
    if (data.tag !== expectedTag) {
      ctx.addIssue({
        code: "custom",
        path: ["tag"],
        message: `Metadata tag "${data.tag}" must match "v${data.version}".`,
      });
    }
  });

const CheckoutInstalledReleaseMetadataSchema = z
  .strictObject({
    schemaVersion: z.literal(RELEASE_METADATA_SCHEMA_VERSION),
    version: CheckoutReleaseVersionSchema,
    releaseSeq: z.null(),
    tag: CheckoutReleaseVersionSchema.nullable().optional(),
    commitSha: GitCommitShaSchema,
    target: ReleaseTargetSchema,
    nodeVersion: ReleaseVersionSchema,
    builtAt: z.iso.datetime(),
    buildId: ReleaseBuildIdSchema,
  })
  .superRefine((data, ctx) => {
    if (!isValidCheckoutMetadataTag(data) && typeof data.tag === "string") {
      ctx.addIssue({
        code: "custom",
        path: ["tag"],
        message: formatCheckoutTagMismatch(data.tag, data.version),
      });
    }
  });

export const InstalledReleaseMetadataSchema = z.union([
  OfficialInstalledReleaseMetadataSchema,
  CheckoutInstalledReleaseMetadataSchema,
]);

export type InstalledReleaseMetadata = z.infer<
  typeof InstalledReleaseMetadataSchema
>;

function targetOrderIndex(target: ReleaseTarget): number {
  return RELEASE_TARGETS.indexOf(target);
}

export function serializeReleaseManifest(manifest: ReleaseManifest): string {
  const valid = ReleaseManifestSchema.parse(manifest);
  const sortedArtifacts = [...valid.artifacts]
    .sort((a, b) => targetOrderIndex(a.target) - targetOrderIndex(b.target))
    .map((entry) => ({
      target: entry.target,
      filename: entry.filename,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
      nodeVersion: entry.nodeVersion,
    }));
  const canonical: ReleaseManifest = {
    schemaVersion: valid.schemaVersion,
    version: valid.version,
    releaseSeq: valid.releaseSeq,
    tag: valid.tag,
    commitSha: valid.commitSha,
    publishedAt: valid.publishedAt,
    nodeVersion: valid.nodeVersion,
    artifacts: sortedArtifacts,
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

export function serializeReleaseSignatureFile(
  signature: ReleaseSignatureFile,
): string {
  const valid = ReleaseSignatureFileSchema.parse(signature);
  const canonical: ReleaseSignatureFile = {
    schemaVersion: valid.schemaVersion,
    algorithm: valid.algorithm,
    keyFingerprint: valid.keyFingerprint,
    manifestSha256: valid.manifestSha256,
    signatureBase64: valid.signatureBase64,
    signedAt: valid.signedAt,
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

export function buildReleaseSigningPayload(
  canonicalManifestText: string,
): string {
  return `${RELEASE_SIGNING_DOMAIN}\n${canonicalManifestText}`;
}

export function formatReleaseChecksums(manifest: ReleaseManifest): string {
  const valid = ReleaseManifestSchema.parse(manifest);
  const lines = [...valid.artifacts]
    .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
    .map((entry) => `${entry.sha256}  ${entry.filename}`);
  return `${lines.join("\n")}\n`;
}

export function parseReleaseTagToVersion(tag: string): string | null {
  const parsed = ReleaseTagSchema.safeParse(tag);
  return parsed.success ? parsed.data.slice(1) : null;
}

export function resolveReleaseTarget(
  platform: string,
  arch: string,
): ReleaseTarget | null {
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  return null;
}
