import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrRemoveParams, HerdrWaitParams } from "../adapters/herdr-cross-machine-types.ts";
import {
  HerdrTerminalSchema,
  type HerdrExecResult,
  type HerdrRunParams,
  type RemoteExecParams,
} from "../adapters/herdr-types.ts";
import {
  cleanupWorkGroupWorktree,
  provisionWorkGroupWorktree,
  type WorktreeDeps,
} from "./work-group-worktree.ts";

const REPO = "/srv/work/repos/app";
const TREE = "/srv/work/trees/wg-819-a1b2c3-worker";
const ORIGIN = "https://github.com/acme/app.git";
const REMOTE = "devbox";

function execReply(
  opts: { code?: number | null; stdout?: string; stderr?: string; timedOut?: boolean } = {},
): HerdrExecResult {
  return fakeHcExecResult(opts);
}

function makeDeps(handlers: {
  exec: (p: RemoteExecParams) => Promise<HerdrExecResult>;
  run?: (p: HerdrRunParams) => Promise<ReturnType<typeof HerdrTerminalSchema.parse>>;
  wait?: (p: HerdrWaitParams) => Promise<{ ended: boolean; reason: string; exit_code: number | null; terminal: string }>;
  remove?: (p: HerdrRemoveParams) => Promise<{ removed: string }>;
}): { deps: WorktreeDeps; execCalls: RemoteExecParams[]; removed: string[] } {
  const execCalls: RemoteExecParams[] = [];
  const removed: string[] = [];
  const deps: WorktreeDeps = {
    client: {
      execOnMachine: (p) => {
        execCalls.push(p);
        return handlers.exec(p);
      },
      waitTerminal:
        handlers.wait ??
        ((p) => Promise.resolve({ terminal: p.terminal ?? "", ended: true, reason: "exit", exit_code: 0 })),
    },
    dispatch: {
      runTerminal:
        handlers.run ??
        ((p) =>
          Promise.resolve(
            HerdrTerminalSchema.parse({
              address: `${p.on ?? "m1"}/t99`,
              argv: [...p.argv],
              cwd: p.cwd ?? REPO,
              state: "live",
              created_ms: 0,
            }),
          )),
      removeTerminal: (p) => {
        removed.push(p.terminal);
        return handlers.remove !== undefined
          ? handlers.remove(p)
          : Promise.resolve({ removed: p.terminal });
      },
    },
  };
  return { deps, execCalls, removed };
}

describe("work-group-worktree provision validation and origin checks (#819)", () => {
  it("rejects existing clone pointing to a different origin without fetching or cloning", async () => {
    const { deps, execCalls } = makeDeps({
      exec: () => Promise.resolve(execReply({ stdout: "git@github.com:other/repo.git\n" })),
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "origin_mismatch" });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.argv).toContain("get-url");
  });

  it("rejects existing non-repo directory without running git clone", async () => {
    const { deps, execCalls } = makeDeps({
      exec: (p) => Promise.resolve(p.argv[0] === "test" ? execReply({ code: 0 }) : execReply({ code: 128, stderr: "not a git repo" })),
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "existing_repo_invalid" });
    expect(execCalls.some((c) => c.argv.includes("clone"))).toBe(false);
  });

  it.each([
    { label: "local origin path", patch: { originUrl: "/local/path/repo" }, reason: "invalid_origin_url" },
    { label: "option-like branch", patch: { branch: "--orphan" }, reason: "invalid_branch" },
    { label: "option-like baseRef", patch: { base: { kind: "new_branch" as const, baseRef: "-HEAD" } }, reason: "invalid_base_ref" },
    { label: "empty repoPath", patch: { repoPath: "" }, reason: "invalid_path" },
  ])("rejects $label before issuing any remote exec", async ({ patch, reason }) => {
    const { deps, execCalls } = makeDeps({ exec: () => Promise.resolve(execReply()) });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" }, ...patch,
    });
    expect(result).toMatchObject({ ok: false, reason });
    expect(execCalls).toHaveLength(0);
  });
});

describe("work-group-worktree clone and fetch error propagation (#819)", () => {
  it("propagates thrown execOnMachine errors as exec_failed", async () => {
    const { deps } = makeDeps({ exec: () => Promise.reject(new Error("machine_unreachable")) });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "exec_failed" });
    expect(result.ok ? "" : result.message).toContain("machine_unreachable");
  });

  it("returns clone_failed without fallback terminal when git clone exits non-zero", async () => {
    let runCalled = false;
    const { deps } = makeDeps({
      exec: (p) => {
        if (p.argv.includes("get-url")) return Promise.resolve(execReply({ code: 128 }));
        if (p.argv[0] === "test") return Promise.resolve(execReply({ code: 1 }));
        return Promise.resolve(execReply({ code: 128, stderr: "auth denied" }));
      },
      run: () => {
        runCalled = true;
        return Promise.reject(new Error("should not run"));
      },
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "clone_failed" });
    expect(runCalled).toBe(false);
  });

  it("removes temp terminal when waitTerminal throws after clone timeout", async () => {
    const { deps, removed } = makeDeps({
      exec: (p) => {
        if (p.argv.includes("get-url")) return Promise.resolve(execReply({ code: 128 }));
        if (p.argv[0] === "test") return Promise.resolve(execReply({ code: 1 }));
        return Promise.resolve(execReply({ code: null, timedOut: true }));
      },
      wait: () => Promise.reject(new Error("wait_dropped")),
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "clone_terminal_wait_failed" });
    expect(removed).toEqual([`${REMOTE}/t99`]);
  });
});

describe("work-group-worktree cleanup error handling (#819)", () => {
  it("reports cleanup error instead of swallowing it when temp terminal removal fails", async () => {
    const { deps } = makeDeps({
      exec: (p) => {
        if (p.argv.includes("get-url")) return Promise.resolve(execReply({ code: 128 }));
        if (p.argv[0] === "test") return Promise.resolve(execReply({ code: 1 }));
        return Promise.resolve(execReply({ code: null, timedOut: true }));
      },
      remove: () => Promise.reject(new Error("rm_permission_denied")),
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "clone_terminal_cleanup_failed" });
    expect(result.ok ? "" : result.message).toContain("rm_permission_denied");
  });
});

describe("work-group-worktree fetch, add, and cleanup failures (#819)", () => {
  it("returns fetch_failed and skips worktree add when fetch fails", async () => {
    const { deps, execCalls } = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : execReply({ code: 128, stderr: "network error" })),
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "fetch_failed" });
    expect(execCalls.some((c) => c.argv.includes("worktree"))).toBe(false);
  });

  it("returns worktree_add_failed when git worktree add fails", async () => {
    const { deps } = makeDeps({
      exec: (p) => {
        if (p.argv.includes("get-url")) return Promise.resolve(execReply({ stdout: `${ORIGIN}\n` }));
        if (p.argv.includes("fetch")) return Promise.resolve(execReply());
        return Promise.resolve(execReply({ code: 128, stderr: "branch already exists" }));
      },
    });
    const result = await provisionWorkGroupWorktree(deps, {
      machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
      base: { kind: "new_branch", baseRef: "origin/main" },
    });
    expect(result).toMatchObject({ ok: false, reason: "worktree_add_failed" });
  });

  it("cleanup throws on test -e timeout, status failure, remove failure, and invalid inputs", async () => {
    const timeoutDeps = makeDeps({ exec: () => Promise.resolve(execReply({ code: null, timedOut: true })) });
    await expect(cleanupWorkGroupWorktree(timeoutDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/timed out/u);

    const statusFailDeps = makeDeps({
      exec: (p) => Promise.resolve(p.argv[0] === "test" ? execReply({ code: 0 }) : execReply({ code: 128, stderr: "corrupt index" })),
    });
    await expect(cleanupWorkGroupWorktree(statusFailDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/corrupt index/u);
    expect(statusFailDeps.execCalls.some((c) => c.argv.includes("remove"))).toBe(false);

    const removeFailDeps = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("remove") ? execReply({ code: 128, stderr: "locked" }) : execReply({ code: 0 })),
    });
    await expect(cleanupWorkGroupWorktree(removeFailDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/locked/u);
    await expect(cleanupWorkGroupWorktree(removeFailDeps.deps, { machine: REMOTE, repoPath: "", worktreePath: TREE })).rejects.toThrow(/non-empty/u);
  });
});
