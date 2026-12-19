import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  isMissingTranscriptPathError,
  toTranscriptUnreadableError,
} from "./sqlite-cache-error.ts";

export function hashCanonicalPathSha256(filePath: string): Buffer {
  return createHash("sha256").update(filePath, "utf8").digest();
}

/**
 * Resolves symlinks for `rawPath`; when `rawPath` (or intermediate segments)
 * does not exist yet on disk, resolves symlinks on the deepest existing
 * ancestor directory (e.g. macOS `/var` -> `/private/var`) and re-attaches
 * the trailing path segments so root hashes remain stable across creation
 * and deletion.
 */
export function canonicalizeWithExistingAncestor(rawPath: string): string {
  const resolved = resolve(rawPath);
  const missingSegments: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const realBase = realpathSync(cursor);
      return missingSegments.length === 0
        ? realBase
        : join(realBase, ...missingSegments.reverse());
    } catch (err: unknown) {
      if (!isMissingTranscriptPathError(err)) {
        throw toTranscriptUnreadableError(err);
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingSegments.push(basename(cursor));
      cursor = parent;
    }
  }
}

export function collectCanonicalRootHashes(roots: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const rawRoot of roots) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) continue;
    const canonicalRoot = canonicalizeWithExistingAncestor(trimmed);
    out.add(hashCanonicalPathSha256(canonicalRoot).toString("hex"));
  }
  return out;
}
