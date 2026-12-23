import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeTailscaleDnsName, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { ServerLogger } from "../logger.ts";

export const TAILSCALE_HOST_CACHE_FILE_NAME = "tailscale-host-cache.json";

const TailscaleHostCacheSchema = z.object({
  dnsName: z.string(),
});

export type ReadTailscaleHostCacheResult =
  | { readonly ok: true; readonly dnsName: string }
  | { readonly ok: false; readonly reason: "missing" | "invalid_dns_name" }
  | { readonly ok: false; readonly reason: "read_error" | "parse_error"; readonly errorCode: string };

export function extractErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}

function isEnoentError(err: unknown): boolean {
  return extractErrorCode(err) === "ENOENT";
}

export function readTailscaleHostCache(
  cacheFilePath: string,
): ReadTailscaleHostCacheResult {
  let raw: string;
  try {
    raw = readFileSync(cacheFilePath, "utf8");
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "read_error", errorCode: extractErrorCode(err) };
  }
  try {
    const parsed = parseJson(raw, TailscaleHostCacheSchema);
    const dnsName = normalizeTailscaleDnsName(parsed.dnsName);
    if (dnsName === null) {
      return { ok: false, reason: "invalid_dns_name" };
    }
    return { ok: true, dnsName };
  } catch (err: unknown) {
    return { ok: false, reason: "parse_error", errorCode: extractErrorCode(err) };
  }
}

export function loadInitialCachedDnsName(
  cacheFilePath: string | undefined,
  logger: Pick<ServerLogger, "warn">,
): string | null {
  if (cacheFilePath === undefined) return null;
  const result = readTailscaleHostCache(cacheFilePath);
  if (result.ok) return result.dnsName;
  if (result.reason !== "missing") {
    const errorCode = "errorCode" in result ? result.errorCode : undefined;
    logger.warn("tailscale_host_cache_error", {
      op: "read",
      reason: result.reason,
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  }
  return null;
}

export function writeTailscaleHostCache(
  cacheFilePath: string,
  dnsName: string,
  logger: Pick<ServerLogger, "warn">,
): void {
  const normalized = normalizeTailscaleDnsName(dnsName);
  if (normalized === null) return;
  const tempPath = `${cacheFilePath}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(cacheFilePath), { recursive: true, mode: 0o700 });
    writeFileSync(tempPath, `${JSON.stringify({ dnsName: normalized })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, cacheFilePath);
  } catch (err: unknown) {
    const cleanupErrorCode = cleanupTempCacheFile(tempPath);
    logger.warn("tailscale_host_cache_error", {
      op: "write",
      errorCode: extractErrorCode(err),
      ...(cleanupErrorCode !== null ? { cleanupErrorCode } : {}),
    });
  }
}

function cleanupTempCacheFile(tempPath: string): string | null {
  try {
    rmSync(tempPath, { force: true });
    return null;
  } catch (cleanupErr: unknown) {
    return isEnoentError(cleanupErr) ? null : extractErrorCode(cleanupErr);
  }
}

export function deleteTailscaleHostCache(
  cacheFilePath: string,
  logger: Pick<ServerLogger, "warn">,
): void {
  try {
    rmSync(cacheFilePath, { force: true });
  } catch (err: unknown) {
    logger.warn("tailscale_host_cache_error", {
      op: "delete",
      errorCode: extractErrorCode(err),
    });
  }
}
