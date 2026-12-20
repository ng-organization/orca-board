import { posix } from "node:path";

export const MIN_HC_VERSION = [0, 1, 23] as const;
export const MIN_HC_VERSION_TEXT = "0.1.23";
export const PINNED_GITLEAKS_VERSION = "8.30.1";
export const SHIM_DIGEST_PATTERN = /^[0-9a-f]{64}$/iu;
export const SHIM_BINS: readonly string[] = ["git", "gh"];
export const SUPPORTED_SQLITE_SCHEMA_VERSION = 18;

export function parseSemverTuple(raw: string): readonly [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isAtLeastMinHcVersion(
  version: readonly [number, number, number],
  minVersion: readonly [number, number, number] = MIN_HC_VERSION,
): boolean {
  if (version[0] !== minVersion[0]) return version[0] > minVersion[0];
  if (version[1] !== minVersion[1]) return version[1] > minVersion[1];
  return version[2] >= minVersion[2];
}

export type HcVersionEvaluation =
  | { readonly ok: true; readonly version: string; readonly tuple: readonly [number, number, number] }
  | { readonly ok: false; readonly reason: "unparseable" | "too_old"; readonly version: string | null };

export function evaluateHcVersionOutput(rawOutput: string): HcVersionEvaluation {
  const parsed = parseSemverTuple(rawOutput.trim());
  if (parsed === null) {
    return { ok: false, reason: "unparseable", version: null };
  }
  const versionText = parsed.join(".");
  if (!isAtLeastMinHcVersion(parsed)) {
    return { ok: false, reason: "too_old", version: versionText };
  }
  return { ok: true, version: versionText, tuple: parsed };
}

export function normalizeToolVersion(raw: string): string {
  return raw.trim().replace(/^v/u, "");
}

export function checkGitleaksVersionOutput(
  rawOutput: string,
  expectedVersion: string = PINNED_GITLEAKS_VERSION,
): { readonly ok: true; readonly version: string } | { readonly ok: false; readonly expected: string; readonly actual: string } {
  const expected = normalizeToolVersion(expectedVersion);
  const actual = normalizeToolVersion(rawOutput);
  if (actual.length === 0 || actual !== expected) {
    return { ok: false, expected, actual: actual.length > 0 ? actual : "empty" };
  }
  return { ok: true, version: actual };
}

export function matchSingleQuotedVar(content: string, name: string): string | null {
  const pattern = new RegExp(`^${name}='([^'\\r\\n]*)'(?:\\s*\\\\)?\\s*$`, "mu");
  const match = pattern.exec(content);
  return match?.[1] ?? null;
}

export function extractShimExecLine(content: string): {
  readonly nodeBin: string;
  readonly entryPath: string;
} | null {
  const match = /^exec\s+'([^'\r\n]+)'\s+'([^'\r\n]+\.mjs)'/mu.exec(content);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { nodeBin: match[1], entryPath: match[2] };
}

export function extractShimSnapshotDir(content: string): string | null {
  const execInfo = extractShimExecLine(content);
  if (execInfo === null) return null;
  const dir = posix.dirname(execInfo.entryPath);
  return dir.length > 0 && dir !== "." ? dir : null;
}

export interface ParsedShimLauncherInfo {
  readonly bin: string;
  readonly digest: string;
  readonly snapshotDir: string;
  readonly nodeBin: string;
  readonly gitleaksBin: string | null;
  readonly privateConfigPath: string | null;
  readonly referencesVersionsDir: boolean;
}

export function pathReferencesVersionsDir(
  candidate: string | null | undefined,
  installRoot?: string | null,
): boolean {
  if (candidate === null || candidate === undefined || candidate.length === 0) return false;
  const normalized = posix.normalize(candidate.replaceAll("\\", "/"));
  if (installRoot !== null && installRoot !== undefined && installRoot.length > 0) {
    const normalizedRoot = posix.normalize(installRoot.replaceAll("\\", "/")).replace(/\/$/u, "");
    return normalized.startsWith(`${normalizedRoot}/versions/`);
  }
  return /\/versions\/[^/]+\/bin\/node$/u.test(normalized);
}

export function validateShimLauncherContent(input: {
  readonly bin: string;
  readonly shimPath: string;
  readonly raw: Buffer;
  readonly expectedDigest?: string;
  readonly installRoot?: string | null;
}): { readonly ok: true; readonly info: ParsedShimLauncherInfo } | { readonly ok: false; readonly reason: string } {
  const { bin, shimPath, raw, expectedDigest, installRoot } = input;
  if (raw.includes(0)) {
    return { ok: false, reason: `${bin} at "${shimPath}" is a native binary, not a leak-guard shim` };
  }
  const content = raw.toString("utf8");
  const digest = matchSingleQuotedVar(content, "ORCA_BOARD_SHIM_DIGEST");
  if (digest === null || !SHIM_DIGEST_PATTERN.test(digest)) {
    return { ok: false, reason: `${bin} shim at "${shimPath}" is missing a valid 64-hex ORCA_BOARD_SHIM_DIGEST` };
  }
  if (expectedDigest !== undefined && digest.toLowerCase() !== expectedDigest.toLowerCase()) {
    return { ok: false, reason: `${bin} shim digest mismatch (expected ${expectedDigest}, got ${digest})` };
  }
  const execInfo = extractShimExecLine(content);
  const snapshotDir = execInfo !== null ? posix.dirname(execInfo.entryPath) : null;
  if (execInfo === null || snapshotDir === null || snapshotDir.length === 0 || snapshotDir === ".") {
    return { ok: false, reason: `${bin} shim at "${shimPath}" does not declare a .mjs snapshot entry` };
  }
  const declaredNodeBin = matchSingleQuotedVar(content, "ORCA_BOARD_NODE_BIN");
  const referencesVersionsDir =
    pathReferencesVersionsDir(execInfo.nodeBin, installRoot) ||
    pathReferencesVersionsDir(declaredNodeBin, installRoot);
  return {
    ok: true,
    info: {
      bin,
      digest,
      snapshotDir,
      nodeBin: declaredNodeBin ?? execInfo.nodeBin,
      gitleaksBin: matchSingleQuotedVar(content, "ORCA_BOARD_GITLEAKS_BIN"),
      privateConfigPath: matchSingleQuotedVar(content, "ORCA_BOARD_PRIVATE_GITLEAKS"),
      referencesVersionsDir,
    },
  };
}

export async function verifyShimManifestJson(
  rawJson: string,
  expectedVersion?: string,
): Promise<{ readonly ok: true; readonly version: string } | { readonly ok: false; readonly reason: string }> {
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const manifestSchema = z.object({ version: z.string().min(1) });
  let version: string;
  try {
    version = parseJson(rawJson, manifestSchema).version;
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `invalid JSON or missing version: ${detail}` };
  }
  if (expectedVersion !== undefined && version !== expectedVersion) {
    return { ok: false, reason: `version mismatch (expected ${expectedVersion}, got ${version})` };
  }
  return { ok: true, version };
}
