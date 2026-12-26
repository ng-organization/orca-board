import { expect, it } from "vitest";
import { InstalledReleaseMetadataSchema } from "../index.ts";

const BASE_METADATA = {
  schemaVersion: 1,
  version: "0.4.0",
  releaseSeq: 7,
  tag: "v0.4.0",
  commitSha: "a".repeat(40),
  target: "darwin-arm64",
  nodeVersion: "26.13.1",
  builtAt: "2026-12-18T08:00:00.000Z",
} as const;

const LEGAL_BUILD_IDS = ["0.4.0-7", "a1b2c3d4e5f6", "Index-Dq826aBc", "build.20261218"] as const;

const ILLEGAL_BUILD_IDS = [
  "",
  "a/b",
  "../etc",
  "/abs",
  "a\\b",
  "has space",
  " leading",
  "line\nbreak",
  "tab\tx",
  "nul\u0000x",
  "<script>",
  "a@b",
  "a%2Fb",
  "a?b",
  "a#b",
  "构建号",
] as const;

it("AC1: metadata JSON without buildId (existing fixtures) still parses unchanged", () => {
  const parsed = InstalledReleaseMetadataSchema.safeParse(BASE_METADATA);
  expect(parsed.success).toBe(true);
  expect(parsed.data).toEqual(BASE_METADATA);
});

it("AC1: a legal buildId (letters/digits/hyphen/dot) is accepted and kept on the parsed metadata", () => {
  const outcomes = LEGAL_BUILD_IDS.map((buildId) => {
    const parsed = InstalledReleaseMetadataSchema.safeParse({ ...BASE_METADATA, buildId });
    return { buildId, success: parsed.success, data: parsed.data };
  });
  expect(outcomes).toEqual(
    LEGAL_BUILD_IDS.map((buildId) => ({ buildId, success: true, data: { ...BASE_METADATA, buildId } })),
  );
});

it("AC1: an empty buildId, or one with path separators / illegal characters, is rejected", () => {
  const accepted = ILLEGAL_BUILD_IDS.filter(
    (buildId) => InstalledReleaseMetadataSchema.safeParse({ ...BASE_METADATA, buildId }).success,
  );
  expect(accepted).toEqual([]);
});

it("AC1: a non-string buildId is rejected", () => {
  for (const buildId of [123, true, ["abc"], { id: "abc" }]) {
    expect(InstalledReleaseMetadataSchema.safeParse({ ...BASE_METADATA, buildId }).success, JSON.stringify(buildId)).toBe(false);
  }
});
