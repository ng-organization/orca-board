import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  TAILSCALE_HOST_CACHE_FILE_NAME,
  deleteTailscaleHostCache,
  loadInitialCachedDnsName,
  readTailscaleHostCache,
  writeTailscaleHostCache,
} from "./tailscale-host-cache.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createLogger() {
  const warnings: Array<{ readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }> = [];
  return {
    warnings,
    warn(event: string, fields?: Readonly<Record<string, unknown>>): void {
      warnings.push({ event, ...(fields !== undefined ? { fields } : {}) });
    },
  };
}

it("writes cache atomically with 0600 permissions, normalizes host, and deletes idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-host-cache-unit-"));
  tempDirs.push(root);
  const cachePath = join(root, "state", TAILSCALE_HOST_CACHE_FILE_NAME);
  const logger = createLogger();

  expect(readTailscaleHostCache(cachePath)).toEqual({ ok: false, reason: "missing" });
  expect(loadInitialCachedDnsName(cachePath, logger)).toBeNull();
  expect(logger.warnings).toEqual([]);

  writeTailscaleHostCache(cachePath, "M1.Tailnet.Example.", logger);
  expect(existsSync(cachePath)).toBe(true);
  expect((statSync(cachePath).mode & 0o777).toString(8)).toBe("600");
  expect(readTailscaleHostCache(cachePath)).toEqual({ ok: true, dnsName: "m1.tailnet.example" });
  expect(loadInitialCachedDnsName(cachePath, logger)).toBe("m1.tailnet.example");

  deleteTailscaleHostCache(cachePath, logger);
  expect(existsSync(cachePath)).toBe(false);
  deleteTailscaleHostCache(cachePath, logger);
  expect(logger.warnings).toEqual([]);
});

it("ignores corrupt or invalid cache contents without leaking domains", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-host-cache-corrupt-"));
  tempDirs.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const cachePath = join(stateDir, TAILSCALE_HOST_CACHE_FILE_NAME);
  const logger = createLogger();

  writeFileSync(cachePath, "not-json m1.tailnet.example", "utf8");
  expect(readTailscaleHostCache(cachePath)).toMatchObject({ ok: false, reason: "parse_error" });
  expect(loadInitialCachedDnsName(cachePath, logger)).toBeNull();
  expect(JSON.stringify(logger.warnings)).not.toContain("tailnet.example");

  writeFileSync(cachePath, JSON.stringify({ dnsName: "192.0.2.1" }), "utf8");
  expect(readTailscaleHostCache(cachePath)).toEqual({ ok: false, reason: "invalid_dns_name" });
  expect(loadInitialCachedDnsName(cachePath, logger)).toBeNull();
});
