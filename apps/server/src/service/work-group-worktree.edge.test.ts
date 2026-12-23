import { describe, expect, it } from "vitest";
import type { HerdrKillParams, HerdrRemoveParams, HerdrWaitParams } from "../adapters/herdr-cross-machine-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrExecResult, type HerdrRunParams, type HerdrTerminal, type RemoteExecParams } from "../adapters/herdr-types.ts";
import { cleanupWorkGroupWorktree, provisionWorkGroupWorktree, type ProvisionWorkGroupWorktreeInput, type WorktreeDeps } from "./work-group-worktree.ts";

const REPO = "/srv/work/repos/app";
const TREE = "/srv/work/trees/wg-819-a1b2c3-worker";
const ORIGIN = "https://github.com/acme/app.git";
const REMOTE = "devbox";

const execReply = (opts: { code?: number | null; stdout?: string; stderr?: string; timedOut?: boolean } = {}): HerdrExecResult => fakeHcExecResult(opts);
const mkTerminal = (address: string, argv: readonly string[], cwd = REPO): HerdrTerminal =>
  HerdrTerminalSchema.parse({ address, argv: [...argv], cwd, state: "live", created_ms: 0 });
const provInput = (patch: Partial<ProvisionWorkGroupWorktreeInput> = {}): ProvisionWorkGroupWorktreeInput => ({
  machine: REMOTE, repoPath: REPO, originUrl: ORIGIN, worktreePath: TREE, branch: "feat/819",
  base: { kind: "new_branch", baseRef: "origin/main" }, ...patch,
});

function cloneTimeoutExec(p: RemoteExecParams): Promise<HerdrExecResult> {
  if (p.argv.includes("get-url")) return Promise.resolve(execReply({ code: 128 }));
  if (p.argv[0] === "test") return Promise.resolve(execReply({ code: 1 }));
  if (p.argv.includes("clone")) return Promise.resolve(execReply({ code: null, timedOut: true }));
  return Promise.resolve(execReply());
}

function makeDeps(handlers: {
  exec: (p: RemoteExecParams) => Promise<HerdrExecResult>;
  run?: (p: HerdrRunParams) => Promise<HerdrTerminal>;
  wait?: (p: HerdrWaitParams) => Promise<{ ended: boolean; reason: string; exit_code: number | null; terminal: string }>;
  kill?: (p: HerdrKillParams) => Promise<HerdrTerminal>;
  remove?: (p: HerdrRemoveParams) => Promise<{ removed: string }>;
}): { deps: WorktreeDeps; execCalls: RemoteExecParams[]; removed: string[]; events: string[] } {
  const execCalls: RemoteExecParams[] = [];
  const removed: string[] = [];
  const events: string[] = [];
  const killFn = handlers.kill;
  const dispatch: WorktreeDeps["dispatch"] = {
    runTerminal: handlers.run ?? ((p) => { events.push("run"); return Promise.resolve(mkTerminal(`${p.on ?? "m1"}/t99`, p.argv, p.cwd)); }),
    ...(killFn === undefined ? {} : { killTerminal: (p: HerdrKillParams) => { events.push(`kill:${p.terminal}`); return killFn(p); } }),
    removeTerminal: (p) => {
      events.push(`remove:${p.terminal}`);
      removed.push(p.terminal);
      return handlers.remove !== undefined ? handlers.remove(p) : Promise.resolve({ removed: p.terminal });
    },
  };
  const deps: WorktreeDeps = {
    client: {
      execOnMachine: (p) => { execCalls.push(p); return handlers.exec(p); },
      waitTerminal: handlers.wait ?? ((p) => { events.push("wait"); return Promise.resolve({ terminal: p.terminal ?? "", ended: true, reason: "exit", exit_code: 0 }); }),
    },
    dispatch,
  };
  return { deps, execCalls, removed, events };
}

class BoundClient {
  private readonly tag: string;
  readonly calls: string[] = [];
  constructor(tag: string) { this.tag = tag; }
  execOnMachine(p: RemoteExecParams): Promise<HerdrExecResult> { this.calls.push(`${this.tag}:exec`); return cloneTimeoutExec(p); }
  waitTerminal(p: HerdrWaitParams): Promise<{ ended: boolean; reason: string; exit_code: number | null; terminal: string }> {
    this.calls.push(`${this.tag}:wait`);
    return Promise.resolve({ terminal: p.terminal ?? "", ended: true, reason: "exit", exit_code: 0 });
  }
}

class BoundDispatch {
  private readonly tag: string;
  readonly calls: string[] = [];
  constructor(tag: string) { this.tag = tag; }
  runTerminal(p: HerdrRunParams): Promise<HerdrTerminal> { this.calls.push(`${this.tag}:run`); return Promise.resolve(mkTerminal(`${p.on ?? "m1"}/t7`, p.argv, p.cwd)); }
  killTerminal(p: HerdrKillParams): Promise<HerdrTerminal> { this.calls.push(`${this.tag}:kill`); return Promise.resolve(mkTerminal(p.terminal, ["git"])); }
  removeTerminal(p: HerdrRemoveParams): Promise<{ removed: string }> { this.calls.push(`${this.tag}:remove`); return Promise.resolve({ removed: p.terminal }); }
}

describe("work-group-worktree validation and origin checks (#819)", () => {
  it("rejects mismatched origin and invalid existing path (including get-url exit code)", async () => {
    const mismatch = makeDeps({ exec: () => Promise.resolve(execReply({ stdout: "git@github.com:other/repo.git\n" })) });
    expect(await provisionWorkGroupWorktree(mismatch.deps, provInput())).toMatchObject({ ok: false, reason: "origin_mismatch" });
    expect(mismatch.execCalls).toHaveLength(1);

    const invalid = makeDeps({
      exec: (p) => Promise.resolve(p.argv[0] === "test" ? execReply({ code: 0 }) : execReply({ code: 128, stderr: "not a git repo" })),
    });
    const invalidRes = await provisionWorkGroupWorktree(invalid.deps, provInput());
    expect(invalidRes).toMatchObject({ ok: false, reason: "existing_repo_invalid" });
    expect(invalidRes.ok ? "" : invalidRes.message).toContain("exit code 128");
    expect(invalid.execCalls.some((c) => c.argv.includes("clone"))).toBe(false);
  });

  it("treats test -e exit code 2 as repo_check_failed without cloning", async () => {
    const { deps, execCalls } = makeDeps({
      exec: (p) => Promise.resolve(p.argv[0] === "test" ? execReply({ code: 2, stderr: "permission denied" }) : execReply({ code: 128 })),
    });
    const result = await provisionWorkGroupWorktree(deps, provInput());
    expect(result).toMatchObject({ ok: false, reason: "repo_check_failed" });
    expect(result.ok ? "" : result.message).toContain("exit code 2");
    expect(execCalls.some((c) => c.argv.includes("clone"))).toBe(false);
  });

  it.each([
    { label: "local origin path", patch: { originUrl: "/local/path/repo" }, reason: "invalid_origin_url" },
    { label: "option-like branch", patch: { branch: "--orphan" }, reason: "invalid_branch" },
    { label: "option-like baseRef", patch: { base: { kind: "new_branch" as const, baseRef: "-HEAD" } }, reason: "invalid_base_ref" },
    { label: "empty repoPath", patch: { repoPath: "" }, reason: "invalid_path" },
  ])("rejects $label before issuing any remote exec", async ({ patch, reason }) => {
    const { deps, execCalls } = makeDeps({ exec: () => Promise.resolve(execReply()) });
    expect(await provisionWorkGroupWorktree(deps, provInput(patch))).toMatchObject({ ok: false, reason });
    expect(execCalls).toHaveLength(0);
  });
});

describe("work-group-worktree temp terminal clone & this-binding (#819)", () => {
  it("preserves this binding when client and dispatch are class instances", async () => {
    const client = new BoundClient("c");
    const dispatch = new BoundDispatch("d");
    const result = await provisionWorkGroupWorktree({ client, dispatch }, provInput());
    expect(result).toMatchObject({ ok: true });
    expect(client.calls).toContain("c:wait");
    expect(dispatch.calls).toEqual(["d:run", "d:remove"]);
  });

  it("loops waitTerminal while ended is false until clone completes", async () => {
    let polls = 0;
    const { deps, removed, execCalls } = makeDeps({
      exec: cloneTimeoutExec,
      wait: (p) => {
        polls += 1;
        return Promise.resolve({ terminal: p.terminal ?? "", ended: polls >= 3, reason: polls >= 3 ? "exit" : "timeout", exit_code: polls >= 3 ? 0 : null });
      },
    });
    expect(await provisionWorkGroupWorktree(deps, provInput())).toMatchObject({ ok: true });
    expect(polls).toBe(3);
    expect(removed).toEqual([`${REMOTE}/t99`]);
    expect(execCalls.some((c) => c.argv.includes("worktree") && c.argv.includes("add"))).toBe(true);
  });

  it("kills then removes temp terminal when waitTerminal stays ended: false past cap", async () => {
    const { deps, events, execCalls } = makeDeps({
      exec: cloneTimeoutExec,
      wait: (p) => Promise.resolve({ terminal: p.terminal ?? "", ended: false, reason: "timeout", exit_code: null }),
      kill: (p) => Promise.resolve(mkTerminal(p.terminal, ["git"])),
    });
    const result = await provisionWorkGroupWorktree(deps, provInput());
    expect(result).toMatchObject({ ok: false, reason: "clone_terminal_wait_timeout" });
    expect(events.slice(-2)).toEqual([`kill:${REMOTE}/t99`, `remove:${REMOTE}/t99`]);
    expect(execCalls.some((c) => c.argv.includes("worktree"))).toBe(false);
  });

  it("surfaces kill and remove failures instead of swallowing them when main clone fails", async () => {
    const waitThrow = makeDeps({
      exec: cloneTimeoutExec,
      wait: () => Promise.reject(new Error("wait_dropped")),
      kill: () => Promise.reject(new Error("kill_denied")),
      remove: () => Promise.reject(new Error("still_running")),
    });
    const res1 = await provisionWorkGroupWorktree(waitThrow.deps, provInput());
    expect(res1).toMatchObject({ ok: false, reason: "clone_terminal_wait_failed" });
    const msg1 = res1.ok ? "" : res1.message;
    expect(msg1).toContain("failed: call_failed");
    expect(msg1).toContain("killTerminal: call_failed");
    expect(msg1).toContain("removeTerminal: call_failed");

    const rmFailOnSuccess = makeDeps({ exec: cloneTimeoutExec, remove: () => Promise.reject(new Error("rm_permission_denied")) });
    const res2 = await provisionWorkGroupWorktree(rmFailOnSuccess.deps, provInput());
    expect(res2).toMatchObject({ ok: false, reason: "clone_terminal_cleanup_failed" });
    expect(res2.ok ? "" : res2.message).toContain("removeTerminal: call_failed");
  });
});

describe("work-group-worktree branch safety, errors & cleanup (#819)", () => {
  it("refuses remote_branch resume when local branch has unpushed commits (never uses -B)", async () => {
    const { deps, execCalls } = makeDeps({
      exec: (p) => {
        if (p.argv.includes("get-url")) return Promise.resolve(execReply({ stdout: `${ORIGIN}\n` }));
        if (p.argv.includes("show-ref")) return Promise.resolve(execReply({ code: 0 }));
        if (p.argv.includes("merge-base")) return Promise.resolve(execReply({ code: 1 }));
        return Promise.resolve(execReply());
      },
    });
    const result = await provisionWorkGroupWorktree(deps, provInput({ branch: "feat/819-r", base: { kind: "remote_branch" } }));
    expect(result).toMatchObject({ ok: false, reason: "local_branch_has_unpushed_commits" });
    expect(execCalls.some((c) => c.argv.includes("worktree") || c.argv.includes("-B"))).toBe(false);
  });

  it("fast-forwards safely when local branch is ancestor, uses --track when absent, and --no-track for new_branch", async () => {
    const existing = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : execReply({ code: 0 })),
    });
    expect(await provisionWorkGroupWorktree(existing.deps, provInput({ branch: "feat/819-r", base: { kind: "remote_branch" } }))).toMatchObject({ ok: true });
    expect(existing.execCalls.some((c) => c.argv.includes("refs/heads/feat/819-r:refs/heads/feat/819-r"))).toBe(true);
    expect(existing.execCalls.some((c) => c.argv.includes("-B"))).toBe(false);
    expect(existing.execCalls.at(-1)?.argv).toEqual(["git", "-C", REPO, "worktree", "add", "--", TREE, "feat/819-r"]);

    const absent = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : execReply({ code: p.argv.includes("show-ref") ? 1 : 0 })),
    });
    expect(await provisionWorkGroupWorktree(absent.deps, provInput({ branch: "feat/819-r", base: { kind: "remote_branch" } }))).toMatchObject({ ok: true });
    expect(absent.execCalls.at(-1)?.argv).toEqual(["git", "-C", REPO, "worktree", "add", "-b", "feat/819-r", "--track", "--", TREE, "origin/feat/819-r"]);

    const fresh = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : execReply({ code: 0 })),
    });
    expect(await provisionWorkGroupWorktree(fresh.deps, provInput())).toMatchObject({ ok: true });
    expect(fresh.execCalls.at(-1)?.argv).toEqual(["git", "-C", REPO, "worktree", "add", "-b", "feat/819", "--no-track", "--", TREE, "origin/main"]);
  });

  it("propagates exec, clone, fetch, add, and cleanup failures", async () => {
    const execErr = makeDeps({ exec: () => Promise.reject(new Error("machine_unreachable")) });
    const execRes = await provisionWorkGroupWorktree(execErr.deps, provInput());
    expect(execRes).toMatchObject({ ok: false, reason: "exec_failed" });
    expect(execRes.ok ? "" : execRes.message).toContain("call_failed");

    const cloneErr = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ code: 128 }) : p.argv[0] === "test" ? execReply({ code: 1 }) : execReply({ code: 128, stderr: "auth denied" })),
    });
    expect(await provisionWorkGroupWorktree(cloneErr.deps, provInput())).toMatchObject({ ok: false, reason: "clone_failed" });

    const fetchErr = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : execReply({ code: 128, stderr: "network error" })),
    });
    expect(await provisionWorkGroupWorktree(fetchErr.deps, provInput())).toMatchObject({ ok: false, reason: "fetch_failed" });

    const addErr = makeDeps({
      exec: (p) => Promise.resolve(p.argv.includes("get-url") ? execReply({ stdout: `${ORIGIN}\n` }) : p.argv.includes("fetch") ? execReply() : execReply({ code: 128, stderr: "locked" })),
    });
    expect(await provisionWorkGroupWorktree(addErr.deps, provInput())).toMatchObject({ ok: false, reason: "worktree_add_failed" });

    await expect(cleanupWorkGroupWorktree(execErr.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/machine_unreachable/u);
    const timeoutDeps = makeDeps({ exec: () => Promise.resolve(execReply({ code: null, timedOut: true })) });
    await expect(cleanupWorkGroupWorktree(timeoutDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/timed out/u);
    const statusFailDeps = makeDeps({ exec: (p) => Promise.resolve(p.argv[0] === "test" ? execReply({ code: 0 }) : execReply({ code: 128, stderr: "corrupt index" })) });
    await expect(cleanupWorkGroupWorktree(statusFailDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/git status --porcelain failed .*exit code 128/u);
    const removeFailDeps = makeDeps({ exec: (p) => Promise.resolve(p.argv.includes("remove") ? execReply({ code: 128, stderr: "locked" }) : execReply({ code: 0 })) });
    await expect(cleanupWorkGroupWorktree(removeFailDeps.deps, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).rejects.toThrow(/git worktree remove failed .*exit code 128/u);
    await expect(cleanupWorkGroupWorktree(removeFailDeps.deps, { machine: REMOTE, repoPath: "", worktreePath: TREE })).rejects.toThrow(/non-empty/u);
  });
});
