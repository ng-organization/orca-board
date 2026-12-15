import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceIdSchema, DeviceNameSchema, sha256Hex } from "@orca-board/contract";
import {
  DEFAULT_SERVER_PORT,
  ORCA_ISOLATED_RUN_ENV,
  OwnerCopyCollisionError,
} from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "./adapters/logger.ts";
import { createSqliteStore } from "./adapters/sqlite-store.ts";
import {
  attachProcessLifecycleHandlers,
  executeServerTeardown,
  isServiceModeEnv,
  listenHttpServer,
  recordStartupFailure,
  sanitizeCliErrorMessage,
} from "./server-lifecycle.ts";
import { acquireNonOwnerEphemeralHandle } from "./server-owner-copy-guard.ts";
import { createAuthService } from "./service/auth-service.ts";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("detects ORCA_SERVICE_MODE=1 strictly", () => {
  expect(isServiceModeEnv({ ORCA_SERVICE_MODE: "1" })).toBe(true);
  expect(isServiceModeEnv({ ORCA_SERVICE_MODE: "0" })).toBe(false);
  expect(isServiceModeEnv({})).toBe(false);
});

it("sanitizes home paths and tokens in CLI error messages and startup failure logs", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-lifecycle-test-"));
  tempDirs.push(root);
  const env = {
    HOME: "/home/alice-example",
    ORCA_HOME: join(root, "home"),
  };
  const err = new Error(
    "Failed reading /home/alice-example/.config/orca-board/config.toml with Bearer orca_secret_token_1234567890",
  );

  const sanitized = sanitizeCliErrorMessage(err, env);
  expect(sanitized).not.toContain("/home/alice-example");
  expect(sanitized).not.toContain("orca_secret_token_1234567890");
  expect(sanitized).toContain("~");
  expect(sanitized).toContain("[redacted]");

  const recorded = recordStartupFailure(err, env);
  expect(recorded).toBe(sanitized);

  const diagPath = join(root, "home", "state", "logs", "diagnostic.jsonl");
  const logText = readFileSync(diagPath, "utf8");
  expect(logText).toContain("server_startup_failed");
  expect(logText).not.toContain("/home/alice-example");
  expect(logText).not.toContain("orca_secret_token_1234567890");
});

it("sanitizes custom non-orca-prefixed ORCA_OWNER_TOKEN in error messages and startup logs", () => {
  const root = mkdtempSync(join(tmpdir(), "orca-custom-token-test-"));
  tempDirs.push(root);
  const customToken = "my-custom-owner-secret-987654321";
  const env = {
    HOME: "/home/alice-example",
    ORCA_HOME: join(root, "home"),
    ORCA_OWNER_TOKEN: customToken,
  };
  const err = new Error(`Rejected custom token ${customToken} during boot`);
  const sanitized = sanitizeCliErrorMessage(err, env);
  expect(sanitized).not.toContain(customToken);

  recordStartupFailure(err, env);
  const diagPath = join(root, "home", "state", "logs", "diagnostic.jsonl");
  expect(readFileSync(diagPath, "utf8")).not.toContain(customToken);
});

it("keeps exception handlers active during shutdown drain and forces exit on crash stall", async () => {
  vi.useFakeTimers();
  const loggedErrors: string[] = [];
  const baseLogger = createNoopLogger();
  const logger = {
    ...baseLogger,
    error(event: string): void {
      loggedErrors.push(event);
    },
  };
  const stopDeferred = Promise.withResolvers<boolean>();
  const exitCodes: number[] = [];
  const detach = attachProcessLifecycleHandlers(
    {
      baseUrl: "http://127.0.0.1:47821",
      apiPrefix: "/api",
      shutdownGraceMs: 50,
      logger,
      stop: async () => { await stopDeferred.promise; },
    },
    {
      env: { ORCA_SERVICE_MODE: "1" },
      crashExitDelayMs: 50,
      exitProcess: (code) => {
        exitCodes.push(code);
      },
    },
  );

  try {
    // 1. Trigger graceful SIGTERM shutdown, then fire uncaughtException while drain is still in flight.
    process.emit("SIGTERM");
    process.emit("uncaughtException", new Error("drain_phase_boom"), "uncaughtException");
    expect(loggedErrors).toContain("server_uncaught_exception");
    expect(exitCodes).toEqual([]);

    // 2. If stop() stalls after a crash during drain, forced exit fires with code 1.
    vi.advanceTimersByTime(60);
    expect(exitCodes).toEqual([1]);
    stopDeferred.resolve(true);
    await stopDeferred.promise;
  } finally {
    detach();
    vi.useRealTimers();
    process.exitCode = undefined;
  }
});

it("retries ephemeral port acquisition when port 0 happens to land on the owner port during isolated runs", async () => {
  vi.stubEnv(ORCA_ISOLATED_RUN_ENV, "1");
  const sequence = [DEFAULT_SERVER_PORT, 51234];
  const released: number[] = [];
  let idx = 0;

  const acquired = await acquireNonOwnerEphemeralHandle(
    () => {
      const port = sequence[idx] ?? 51235;
      idx += 1;
      return Promise.resolve({ port });
    },
    (handle) => {
      released.push(handle.port);
      return Promise.resolve();
    },
  );

  expect(acquired.port).toBe(51234);
  expect(released).toEqual([DEFAULT_SERVER_PORT]);
});

it("refuses explicit owner port in listenHttpServer during isolated runs before binding", async () => {
  vi.stubEnv(ORCA_ISOLATED_RUN_ENV, "1");
  await expect(
    listenHttpServer(() => new Response("ok"), "127.0.0.1", DEFAULT_SERVER_PORT),
  ).rejects.toBeInstanceOf(OwnerCopyCollisionError);
});

it("flushes in-flight dirty device usage only after HTTP drain completes and before store.close, isolating flush failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-teardown-order-"));
  tempDirs.push(dir);
  const dbFile = join(dir, "orca.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: "" });
  const devId = DeviceIdSchema.parse("dev:0194b8c2a1f04e7a");
  const tok = `orca_${"c".repeat(43)}`;
  const t0 = "2026-12-15T12:00:00.000Z";
  const tLate = "2026-12-15T12:00:12.000Z";
  store.savePairedDevice({ deviceId: devId, tokenHash: sha256Hex(tok), name: DeviceNameSchema.parse("Phone"), pairedAt: t0 });

  let nowMs = Date.parse(tLate);
  const warnings: string[] = [];
  const logger = { ...createNoopLogger(), warn: (ev: string) => { warnings.push(ev); } };
  const auth = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null,
    lastUsedFlushIntervalMs: 30_000, now: () => new Date(nowMs),
  });

  const events: string[] = [];
  const httpDrain = Promise.withResolvers<{ readonly forced: boolean }>();
  const shutdownState = { shuttingDown: false };
  const teardownPromise = executeServerTeardown({
    shutdownState,
    closeHttp: () => { events.push("http_close_start"); return httpDrain.promise; },
    runtime: {
      stopServices: () => { events.push("services_stopped"); return Promise.resolve(); },
      flushDeviceUsage: () => { events.push("flush_usage"); auth.flushDeviceUsage(); },
      closeStore: () => { events.push("store_closed"); store.close(); },
    },
    releaseLock: () => { events.push("lock_released"); },
    logger,
  });

  // Simulate an in-flight HTTP request authenticating AFTER stopServices() finishes, right before HTTP drain settles.
  await Promise.resolve();
  expect(events).toEqual(["http_close_start", "services_stopped"]);
  nowMs = Date.parse(tLate);
  expect(auth.authenticateBearerHeader(`Bearer ${tok}`)).toEqual({ kind: "owner" });
  httpDrain.resolve({ forced: false });
  expect(await teardownPromise).toEqual({ forced: false });
  expect(events).toEqual(["http_close_start", "services_stopped", "flush_usage", "store_closed", "lock_released"]);

  const reopened = createSqliteStore({ dbFile, backupsDir: "" });
  expect(reopened.getDevice(devId)?.lastUsedAt).toBe(tLate);
  reopened.close();

  // Startup rollback / fatal flush failure must warn without blocking store.close() or lock.release().
  const rollbackEvents: string[] = [];
  await executeServerTeardown({
    shutdownState: { shuttingDown: false },
    closeHttp: null,
    runtime: {
      stopServices: () => { rollbackEvents.push("rollback_services"); return Promise.resolve(); },
      flushDeviceUsage: () => { throw new Error("SQLITE_READONLY"); },
      closeStore: () => { rollbackEvents.push("rollback_store_closed"); },
    },
    releaseLock: () => { rollbackEvents.push("rollback_lock_released"); },
    logger,
  });
  expect(warnings).toContain("device_usage_shutdown_flush_failed");
  expect(rollbackEvents).toEqual(["rollback_services", "rollback_store_closed", "rollback_lock_released"]);
});
