import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "./logger.ts";
import {
  PROJECT_RESOLUTION_CACHE_FILE_NAME,
  createFileProjectResolutionCacheStore,
} from "./project-resolution-cache.ts";
import { classifyLocalGitError } from "./project-resolver-diagnostics.ts";
import {
  BAD_CONFIG, FOLDER_GONE, NOT_A_REPO, REMOTE_REPO_PROJECT, RETRY_MS, TIMED_OUT,
  disposeResolvers, healthy, always, repoExcept, setupUnresolved,
} from "./project-resolver-unresolved-test-fixture.ts";
import { createProjectResolver, type ProjectResolverPort } from "./project-resolver.ts";

const activeResolvers: ProjectResolverPort[] = [];
const tempDirs: string[] = [];

function track(resolver: ProjectResolverPort): ProjectResolverPort {
  activeResolvers.push(resolver);
  return resolver;
}

function makeUnusedClient(): HerdrClientPort {
  return {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: "", ms: 1 })),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

function createWarnRecorder() {
  const records: Array<{ readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }> = [];
  const logger: ServerLogger = {
    ...createNoopLogger(),
    warn(event, fields): void {
      records.push({ event, ...(fields !== undefined ? { fields } : {}) });
    },
  };
  return { records, logger };
}

afterEach(() => {
  disposeResolvers();
  while (activeResolvers.length > 0) activeResolvers.pop()?.dispose?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
  vi.useRealTimers();
});

it("returns resolving on transient remote RPC error, respects backoff, logs diagnostics, and notifies on recovery", async () => {
  vi.useFakeTimers();
  let attempt = 0;
  const { records, logger } = createWarnRecorder();
  const flakyClient: HerdrClientPort = {
    ...makeUnusedClient(),
    execOnMachine: (params) => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("herdr RPC timeout after 8000ms"));
      const out = params.argv.includes("--git-common-dir") ? "/remote/repo/.git" : "git@github.com:org/repo.git";
      return Promise.resolve(fakeHcExecResult({ stdout: out, ms: 12 }));
    },
  };
  const resolver = track(createProjectResolver({
    herdrClient: flakyClient,
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [100, 200],
    random: () => 1,
    logger,
  }));
  const resolvedEvents: ProjectSummary[] = [];
  resolver.onProjectResolved?.((ev) => { resolvedEvents.push(ev.project); });

  expect(await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: true,
  })).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(records[0]?.event).toBe("project_git_transient_failure");
  expect(records[0]?.fields).toMatchObject({ machineCode: "m2", scope: "remote", reason: "remote_git_rpc_error" });
  expect(typeof records[0]?.fields?.["durationMs"]).toBe("number");

  expect(await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: true,
  })).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(attempt).toBe(1);

  await vi.advanceTimersByTimeAsync(100);
  expect(resolvedEvents.map((p) => p.kind)).toEqual(["remote_repo"]);
  const cached = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: true,
  });
  expect(cached.kind).toBe("remote_repo");
});

it("returns resolving without leaking paths on transient local realpath EMFILE and recovers on retry", async () => {
  vi.useFakeTimers();
  let failRealpath = true;
  const { records, logger } = createWarnRecorder();
  const resolver = track(createProjectResolver({
    herdrClient: makeUnusedClient(),
    cacheTtlMs: 60_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [100],
    random: () => 1,
    logger,
    resolveLocalRealpath: (cwd) =>
      failRealpath ? Promise.reject(Object.assign(new Error(`EMFILE: too many open files ${cwd}`), { code: "EMFILE" })) : Promise.resolve(cwd),
    runLocalGit: (cwd, args) =>
      Promise.resolve(
        cwd === "/restricted/demo"
          ? { ok: true, stdout: args.includes("--git-common-dir") ? "/repo/demo/.git" : "https://github.com/org/demo.git" }
          : { ok: false, kind: "git_exit", reason: "unexpected cwd" },
      ),
  }));

  expect(await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/restricted/demo", machineConnected: true,
  })).toEqual(RESOLVING_PROJECT_SUMMARY);
  expect(JSON.stringify(records)).not.toContain("/restricted/demo");
  expect(records[0]?.fields).toMatchObject({ machineCode: "m1", scope: "local", reason: "local_realpath_EMFILE" });

  failRealpath = false;
  await vi.advanceTimersByTimeAsync(100);
  const recovered = await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/restricted/demo", machineConnected: true,
  });
  expect(recovered.kind).toBe("remote_repo");
  expect(recovered.name).toBe("demo");
});

it("persists confirmed projects on disk and restores immediately via SWR across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-proj-cache-"));
  tempDirs.push(dir);
  const cacheFile = join(dir, PROJECT_RESOLUTION_CACHE_FILE_NAME);
  const logger = createNoopLogger();
  const firstStore = createFileProjectResolutionCacheStore(cacheFile, logger);
  const firstResolver = track(createProjectResolver({
    herdrClient: makeUnusedClient(),
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    store: firstStore,
    logger,
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: (cwd, args) =>
      Promise.resolve(
        cwd === "/work/demo"
          ? { ok: true, stdout: args.includes("--git-common-dir") ? "/work/demo/.git" : "https://github.com/org/demo.git" }
          : { ok: false, kind: "git_exit", reason: "not a repo" },
      ),
  }));
  const resolved = await firstResolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/work/demo", machineConnected: true,
  });
  expect(resolved.kind).toBe("remote_repo");
  expect(firstStore.listProjectResolutionCache()).toHaveLength(1);
  firstResolver.dispose?.();

  const releaseRef: { fn: (() => void) | null } = { fn: null };
  let gitStarted = 0;
  const secondResolver = track(createProjectResolver({
    herdrClient: makeUnusedClient(),
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    store: createFileProjectResolutionCacheStore(cacheFile, logger),
    logger,
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: () => {
      gitStarted += 1;
      return new Promise((done) => {
        releaseRef.fn = () => { done({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 }); };
      });
    },
  }));
  const restored = await secondResolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/work/demo", machineConnected: true,
  });
  expect(restored).toEqual(resolved);
  expect(await secondResolver.lookupRemoteRepo(resolved.id)).toBe("github.com/org/demo");
  expect(gitStarted).toBe(1);
  releaseRef.fn?.();
  await Promise.resolve();
  secondResolver.dispose?.();
});

it("classifies killed/timed-out and signal-exited local git errors as transient without leaking paths", () => {
  const timedOut = Object.assign(new Error("Command failed: git -C /Users/secret/repo rev-parse"), {
    killed: true, code: 143, signal: null,
  });
  expect(classifyLocalGitError(timedOut)).toEqual({ kind: "transient", reason: "local_git_timeout" });

  const sigkill = Object.assign(new Error("Command failed"), { killed: false, code: 137, signal: null });
  expect(classifyLocalGitError(sigkill)).toEqual({ kind: "transient", reason: "local_git_exit_signal_9" });

  const notRepo = Object.assign(new Error("fatal: not a git repository"), { killed: false, code: 128, signal: null });
  expect(classifyLocalGitError(notRepo)).toEqual({ kind: "git_exit", reason: "local_git_exit_128" });
});

it("does not retry definitive non-repo directories", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const resolver = track(createProjectResolver({
    herdrClient: makeUnusedClient(),
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [50],
    logger: createNoopLogger(),
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: () => {
      calls += 1;
      return Promise.resolve({ ok: false, kind: "git_exit", reason: "local_git_exit_128" });
    },
  }));
  expect(await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/tmp/plain", machineConnected: true,
  })).toEqual(OTHER_PROJECT_SUMMARY);
  await vi.advanceTimersByTimeAsync(500);
  expect(calls).toBe(1);
});

it("returns resolving (not local) when --git-common-dir succeeds but remote get-url fails transiently, then recovers", async () => {
  vi.useFakeTimers();
  let failOrigin = true;
  const resolver = track(createProjectResolver({
    herdrClient: makeUnusedClient(),
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [100],
    random: () => 1,
    logger: createNoopLogger(),
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: (cwd, args) => {
      if (args.includes("--git-common-dir")) return Promise.resolve({ ok: true, stdout: `${cwd}/.git` });
      if (failOrigin) return Promise.resolve({ ok: false, kind: "transient", reason: "local_git_timeout", durationMs: 3000 });
      return Promise.resolve({ ok: true, stdout: "https://github.com/org/partial.git" });
    },
  }));
  const first = await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/work/partial", machineConnected: true,
  });
  expect(first).toEqual(RESOLVING_PROJECT_SUMMARY);

  failOrigin = false;
  await vi.advanceTimersByTimeAsync(100);
  const recovered = await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/work/partial", machineConnected: true,
  });
  expect(recovered.kind).toBe("remote_repo");
  expect(recovered.name).toBe("partial");
});

it("treats remote signal and exit code > 128 (e.g. 137 OOM) as transient and preserves persisted cache across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-remote-sig-"));
  tempDirs.push(dir);
  const cacheFile = join(dir, PROJECT_RESOLUTION_CACHE_FILE_NAME);
  const { records, logger } = createWarnRecorder();
  const onlineClient: HerdrClientPort = {
    ...makeUnusedClient(),
    execOnMachine: (p) =>
      Promise.resolve(fakeHcExecResult({
        stdout: p.argv.includes("--git-common-dir") ? "/srv/demo/.git" : "https://github.com/org/demo.git",
        ms: 8,
      })),
  };
  const firstResolver = track(createProjectResolver({
    herdrClient: onlineClient, cacheTtlMs: 300_000, remoteExecTimeoutSeconds: 5,
    store: createFileProjectResolutionCacheStore(cacheFile, logger), logger,
  }));
  const expected = await firstResolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/srv/demo", machineConnected: true,
  });
  expect(expected.kind).toBe("remote_repo");
  firstResolver.dispose?.();

  for (const [execRes, expectedReason] of [
    [fakeHcExecResult({ code: 137, stdout: "", stderr: "Killed", ms: 42 }), "remote_git_exit_signal_9"],
    [{ ...fakeHcExecResult({ code: 0, stdout: "", stderr: "", ms: 19 }), signal: 9 }, "remote_git_signal_9"],
  ] as const) {
    let execCalled = false;
    const flakyResolver = track(createProjectResolver({
      herdrClient: {
        ...makeUnusedClient(),
        execOnMachine: () => {
          execCalled = true;
          return Promise.resolve(execRes);
        },
      },
      cacheTtlMs: 300_000, remoteExecTimeoutSeconds: 5, retryBackoffMs: [60_000],
      store: createFileProjectResolutionCacheStore(cacheFile, logger), logger,
    }));
    expect(await flakyResolver.resolveProject({
      machineCode: "m2", hcMachineName: "box", cwd: "/srv/demo", machineConnected: true,
    })).toEqual(expected);
    // Wait until background SWR revalidation has fully completed applyOutcome before disposing.
    await vi.waitFor(() => {
      expect(execCalled).toBe(true);
      expect(records.some((r) => r.fields?.["reason"] === expectedReason)).toBe(true);
    });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    flakyResolver.dispose?.();
  }

  const afterRestart = createFileProjectResolutionCacheStore(cacheFile, logger);
  expect(afterRestart.listProjectResolutionCache().map((e) => e.project)).toEqual([expected]);
});

it("keeps the repository it found while origin is unanswered, then git times out, the folder goes away and the machine disconnects", async () => {
  vi.useFakeTimers();
  const t = setupUnresolved(repoExcept({ origin: BAD_CONFIG, outer: NOT_A_REPO }));
  const found = await t.remote();
  expect(found).toMatchObject({ kind: "local", name: "widgets" });

  for (const [answer, reason] of [[TIMED_OUT, "remote_git_timeout"], [FOLDER_GONE, "remote_git_cwd_missing"]] as const) {
    t.change(always(answer));
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(t.reason()).toBe(reason);
    expect(await t.remote()).toEqual(found);
  }
  expect(await t.remote(false)).toEqual(found);
  expect(t.saved()).toEqual([]);

  t.change(healthy);
  expect(await t.remote()).toMatchObject(REMOTE_REPO_PROJECT);
  expect(t.reason()).toBeNull();
});
