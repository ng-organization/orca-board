import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HC_SESSION_ENV,
  HC_SOCKET_ENV,
  HC_TERMINAL_SOCKET_ENV,
  REAL_VERIFY_RUNTIME_DIR_PREFIX,
} from "@orca-board/host-runtime";
import { expect, it, vi } from "vitest";
import {
  HC_STOP_TIMEOUT_MS,
  assertSafeHcStopEnv,
  assertSafeOwnedRuntimeDir,
  cleanSafeOwnedRuntimeDir,
  ensureSafeOwnedRuntimeDir,
  resolveHcStopClose,
  stopHerdrCoreSession,
} from "./real-verify-hc.ts";

it("accepts only matching orca-verify session env without redirecting sockets", () => {
  const safeSession = "orca-verify-01234567";
  expect(
    assertSafeHcStopEnv({
      hcSession: safeSession,
      verifyEnv: { [HC_SESSION_ENV]: safeSession },
    }),
  ).toBeNull();

  expect(
    assertSafeHcStopEnv({
      hcSession: "default",
      verifyEnv: { [HC_SESSION_ENV]: "default" },
    }),
  ).toContain(HC_SESSION_ENV);
  expect(
    assertSafeHcStopEnv({
      hcSession: safeSession,
      verifyEnv: { [HC_SESSION_ENV]: "" },
    }),
  ).toContain(HC_SESSION_ENV);
  expect(
    assertSafeHcStopEnv({
      hcSession: safeSession,
      verifyEnv: { [HC_SESSION_ENV]: "orca-verify-ffffffff" },
    }),
  ).toContain(HC_SESSION_ENV);
  expect(
    assertSafeHcStopEnv({
      hcSession: safeSession,
      verifyEnv: {
        [HC_SESSION_ENV]: safeSession,
        [HC_SOCKET_ENV]: "/tmp/default.sock",
      },
    }),
  ).toContain(HC_SOCKET_ENV);
  expect(
    assertSafeHcStopEnv({
      hcSession: safeSession,
      verifyEnv: {
        [HC_SESSION_ENV]: safeSession,
        [HC_TERMINAL_SOCKET_ENV]: "/tmp/default.sock",
      },
    }),
  ).toContain(HC_TERMINAL_SOCKET_ENV);
});

it("classifies hc server stop exit outcomes including timeout and non-zero status", () => {
  expect(resolveHcStopClose(0, null, false, "")).toEqual({ kind: "stopped" });
  expect(resolveHcStopClose(3, null, false, "boom\n")).toEqual({
    kind: "failed",
    exitCode: 3,
    reason: "exit code 3: boom",
  });
  expect(resolveHcStopClose(null, "SIGTERM", false, "")).toEqual({
    kind: "failed",
    exitCode: 128,
    reason: "signal SIGTERM",
  });
  expect(resolveHcStopClose(null, "SIGKILL", true, "")).toEqual({
    kind: "failed",
    exitCode: 1,
    reason: `timed out after ${String(HC_STOP_TIMEOUT_MS)}ms`,
  });
});

it("creates, tightens to 0700, cleans, and refuses symlinked, foreign-owned, or out-of-root runtime dirs", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "orca-rt-test-"));
  const outside = await mkdtemp(join(tmpdir(), "orca-rt-outside-"));
  try {
    const validDir = join(scratchRoot, `${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-deadbeef`);
    expect(await assertSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({ ok: true, exists: false });
    expect(await ensureSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({ ok: true });
    expect(((await stat(validDir)).mode & 0o777)).toBe(0o700);
    expect(await assertSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({
      ok: true,
      exists: true,
      mode: 0o700,
    });

    await chmod(validDir, 0o755);
    expect(((await stat(validDir)).mode & 0o777)).toBe(0o755);
    expect(await ensureSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({ ok: true });
    expect(((await stat(validDir)).mode & 0o777)).toBe(0o700);

    const foreignUid = (typeof process.getuid === "function" ? process.getuid() : 1000) + 1;
    await chmod(validDir, 0o755);
    expect((await ensureSafeOwnedRuntimeDir(validDir, scratchRoot, foreignUid)).ok).toBe(false);
    expect(((await stat(validDir)).mode & 0o777)).toBe(0o755);
    expect((await cleanSafeOwnedRuntimeDir(validDir, scratchRoot, foreignUid)).ok).toBe(false);

    expect(await cleanSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({ ok: true });
    expect(await assertSafeOwnedRuntimeDir(validDir, scratchRoot)).toEqual({ ok: true, exists: false });

    const linkedDir = join(scratchRoot, `${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-cafebabe`);
    await chmod(outside, 0o755);
    await symlink(outside, linkedDir, "dir");
    expect((await assertSafeOwnedRuntimeDir(linkedDir, scratchRoot)).ok).toBe(false);
    expect((await ensureSafeOwnedRuntimeDir(linkedDir, scratchRoot)).ok).toBe(false);
    expect(((await stat(outside)).mode & 0o777)).toBe(0o755);
    expect((await cleanSafeOwnedRuntimeDir(linkedDir, scratchRoot)).ok).toBe(false);

    const filePath = join(scratchRoot, `${REAL_VERIFY_RUNTIME_DIR_PREFIX}501-12345678`);
    await writeFile(filePath, "not-a-dir", "utf8");
    expect((await ensureSafeOwnedRuntimeDir(filePath, scratchRoot)).ok).toBe(false);

    const wrongPrefix = join(scratchRoot, "other-dir");
    expect((await ensureSafeOwnedRuntimeDir(wrongPrefix, scratchRoot)).ok).toBe(false);
    expect((await mkdir(join(scratchRoot, "sub"), { mode: 0o700 }), await assertSafeOwnedRuntimeDir(join(scratchRoot, "sub", `${REAL_VERIFY_RUNTIME_DIR_PREFIX}1`), scratchRoot)).ok).toBe(false);
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

it("still runs hc server stop with cwd '/' when process.cwd() throws ENOENT", async () => {
  const session = "orca-verify-01234567";
  const spy = vi.spyOn(process, "cwd").mockImplementation(() => {
    throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
  });
  try {
    const res = await stopHerdrCoreSession({
      hcSession: session,
      verifyEnv: { [HC_SESSION_ENV]: session, ORCA_HC_BIN: "/usr/bin/true" },
    });
    expect(res).toEqual({ kind: "stopped" });
  } finally {
    spy.mockRestore();
  }
});
