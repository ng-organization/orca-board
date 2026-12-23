import { LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { HerdrRpcError } from "./herdr-connection.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";
import { createProjectResolver } from "./project-resolver.ts";

function makeHcLikeClient(existingDirs: ReadonlySet<string>, onCall: () => void): HerdrClientPort {
  return {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => {
      onCall();
      const cwd = params.cwd ?? "";
      if (!existingDirs.has(cwd)) {
        return Promise.reject(new HerdrRpcError(-32000, "spawn_failed", { kind: "spawn_failed" }));
      }
      if (params.argv.includes("--resolve-git-dir")) {
        const target = params.argv.at(-1) ?? "";
        if (target.startsWith("/remote/missing")) {
          return Promise.resolve(fakeHcExecResult({ code: 128, stdout: "", stderr: "fatal: not a gitdir", ms: 4 }));
        }
        return Promise.resolve(fakeHcExecResult({ stdout: target, ms: 4 }));
      }
      if (params.argv.includes("--git-common-dir")) {
        return Promise.resolve(fakeHcExecResult({ stdout: `${cwd}/.git`, ms: 4 }));
      }
      const origin = cwd === "/remote/b" ? "/remote/a" : "/remote/missing";
      return Promise.resolve(fakeHcExecResult({ stdout: origin, ms: 4 }));
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

it("normalizes cross-machine git origin ids, preserves raw remote name case, and falls back to other for non-repo paths", async () => {
  const resolver = createProjectResolver({
    herdrClient: {
      start: () => Promise.resolve(),
      listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
      listMachines: () => Promise.resolve([]),
      execOnMachine: (params) => {
        if (params.cwd === "/srv/orca-board") {
          return Promise.resolve(
            fakeHcExecResult({
              stdout: params.argv.includes("--git-common-dir") ? "/srv/orca-board/.git" : "https://github.com/org/orca-board",
              ms: 5,
            }),
          );
        }
        return Promise.resolve(fakeHcExecResult({ code: 128, stdout: "", stderr: "fatal: not a git repository", ms: 5 }));
      },
      isConnected: () => true,
      close: () => Promise.resolve(),
    },
    cacheTtlMs: 60_000,
    remoteExecTimeoutSeconds: 5,
    logger: createNoopLogger(),
    resolveLocalRealpath: (cwd) => Promise.resolve(cwd),
    runLocalGit: (cwd, args) => {
      if (cwd === "/home/a/worktree-1") {
        if (args.includes("--git-common-dir")) return Promise.resolve({ ok: true, stdout: "/home/a/orca-board/.git" });
        if (args.includes("get-url")) return Promise.resolve({ ok: true, stdout: "git@github.com:org/Orca-Board.git" });
      }
      return Promise.resolve({ ok: false, kind: "git_exit", reason: "not a git repo" });
    },
  });

  const ssh = await resolver.resolveProject({
    machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, cwd: "/home/a/worktree-1", machineConnected: true,
  });
  const https = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/srv/orca-board", machineConnected: true,
  });
  expect({ ...ssh, name: "compared-separately" }).toEqual({ ...https, name: "compared-separately" });
  expect(ssh.kind).toBe("remote_repo");
  expect(ssh.machineCode).toBeNull();
  expect(https.machineCode).toBeNull();
  expect(ssh.name).toBe("Orca-Board");
  expect(https.name).toBe("orca-board");

  const nonRepo = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/srv/scratch", machineConnected: true,
  });
  expect(nonRepo).toEqual(OTHER_PROJECT_SUMMARY);
  expect(await resolver.lookupRemoteRepo(ssh.id)).toBe("github.com/org/orca-board");
  expect(await resolver.lookupRemoteRepo(OTHER_PROJECT_SUMMARY.id)).toBeNull();
});

it("skips remote machine.exec when machine is disconnected and caches successful remote resolutions", async () => {
  let execCalls = 0;
  const fakeClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => {
      execCalls += 1;
      const out = params.argv.includes("--git-common-dir") ? "/remote/repo/.git" : "https://github.com/org/repo.git";
      return Promise.resolve(fakeHcExecResult({ stdout: out, ms: 10 }));
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };

  const resolver = createProjectResolver({
    herdrClient: fakeClient, cacheTtlMs: 60_000, remoteExecTimeoutSeconds: 5, logger: createNoopLogger(),
  });

  // Disconnected machine must NOT invoke machine.exec; unseen paths resolve to `other` without caching
  const offlineProject = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: false,
  });
  expect(offlineProject).toEqual(OTHER_PROJECT_SUMMARY);
  expect(execCalls).toBe(0);

  const online1 = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: true,
  });
  const online2 = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/repo", machineConnected: true,
  });
  expect(online1).toEqual(online2);
  expect(online1.kind).toBe("remote_repo");
  expect(execCalls).toBe(2);
});

it("treats a dangling remote origin as a deterministic cacheable fallback, but keeps retrying a remote folder git cannot start in", async () => {
  vi.useFakeTimers();
  let execCalls = 0;
  const resolver = createProjectResolver({
    herdrClient: makeHcLikeClient(new Set(["/remote/a", "/remote/b"]), () => {
      execCalls += 1;
    }),
    cacheTtlMs: 60_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [100],
    random: () => 1,
    logger: createNoopLogger(),
  });

  const fromA = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/a", machineConnected: true,
  });
  const fromB = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/b", machineConnected: true,
  });
  expect(fromA.kind).toBe("local");
  expect(fromA.name).toBe("a");
  expect(fromB).toEqual(fromA);

  const callsBeforeCache = execCalls;
  expect(await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/a", machineConnected: true,
  })).toEqual(fromA);
  expect(execCalls).toBe(callsBeforeCache);
  expect(vi.getTimerCount()).toBe(0);

  const fromGone = await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/gone", machineConnected: true,
  });
  expect(fromGone).toEqual(OTHER_PROJECT_SUMMARY);
  const callsAfterGone = execCalls;
  expect(await resolver.resolveProject({
    machineCode: "m2", hcMachineName: "box", cwd: "/remote/gone", machineConnected: true,
  })).toEqual(OTHER_PROJECT_SUMMARY);
  expect(execCalls).toBe(callsAfterGone);
  await vi.advanceTimersByTimeAsync(100);
  expect(execCalls).toBe(callsAfterGone + 1);
  resolver.dispose?.();
});

it("keeps previously resolved remote repo after machine disconnects and TTL expires, while unseen paths become other", async () => {
  let nowMs = 1_000;
  let execCalls = 0;
  const fakeClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => {
      execCalls += 1;
      const out = params.argv.includes("--git-common-dir") ? "/remote/repo/.git" : "https://github.com/org/repo.git";
      return Promise.resolve(fakeHcExecResult({ stdout: out, ms: 5 }));
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  const resolver = createProjectResolver({
    herdrClient: fakeClient,
    cacheTtlMs: 1_000,
    remoteExecTimeoutSeconds: 5,
    logger: createNoopLogger(),
    now: () => nowMs,
  });

  const online = await resolver.resolveProject({
    machineCode: "m2",
    hcMachineName: "box",
    cwd: "/remote/repo",
    machineConnected: true,
  });
  expect(online.kind).toBe("remote_repo");
  expect(execCalls).toBe(2);

  nowMs += 5_000;
  const offlineKnown = await resolver.resolveProject({
    machineCode: "m2",
    hcMachineName: "box",
    cwd: "/remote/repo",
    machineConnected: false,
  });
  expect(offlineKnown).toEqual(online);

  const offlineUnseen = await resolver.resolveProject({
    machineCode: "m2",
    hcMachineName: "box",
    cwd: "/remote/unseen",
    machineConnected: false,
  });
  expect(offlineUnseen).toEqual(OTHER_PROJECT_SUMMARY);
  expect(execCalls).toBe(2);
});

afterEach(() => {
  vi.useRealTimers();
});

it("falls back to other but keeps retrying when local realpath throws EACCES or ENOTDIR", async () => {
  vi.useFakeTimers();
  const lookedUp: string[] = [];
  const resolver = createProjectResolver({
    herdrClient: {
      start: () => Promise.resolve(),
      listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
      listMachines: () => Promise.resolve([]),
      execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: "", ms: 1 })),
      isConnected: () => true,
      close: () => Promise.resolve(),
    },
    cacheTtlMs: 60_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [100],
    random: () => 1,
    logger: createNoopLogger(),
    resolveLocalRealpath: (cwd) => {
      lookedUp.push(cwd);
      return Promise.reject(
        cwd === "/restricted/denied"
          ? Object.assign(new Error("EACCES: denied"), { code: "EACCES" })
          : Object.assign(new Error("ENOTDIR: not a dir"), { code: "ENOTDIR" }),
      );
    },
    runLocalGit: () => Promise.resolve({ ok: false, kind: "git_exit", reason: "unused" }),
  });

  expect(await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/restricted/denied", machineConnected: true,
  })).toEqual(OTHER_PROJECT_SUMMARY);
  expect(await resolver.resolveProject({
    machineCode: "m1", hcMachineName: null, cwd: "/restricted/notdir", machineConnected: true,
  })).toEqual(OTHER_PROJECT_SUMMARY);
  expect(lookedUp).toEqual(["/restricted/denied", "/restricted/notdir"]);
  await vi.advanceTimersByTimeAsync(100);
  expect(lookedUp).toEqual(["/restricted/denied", "/restricted/notdir", "/restricted/denied", "/restricted/notdir"]);
  resolver.dispose?.();
});
