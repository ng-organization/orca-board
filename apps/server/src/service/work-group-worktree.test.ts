// 验收测试：#819（#746 M1c-1）第 1、2 条——跨设备仓库克隆 / 拉取、独立 worktree 创建与解散时安全清理。
// 纯内存：用假的 herdr-core（execOnMachine / runTerminal / waitTerminal / removeTerminal）模拟目标设备上的 git，
// 不碰本机真实 herdr，也不真去外网 git clone。路径、设备名全是假的。
//
// 待实现（apps/server/src/service/work-group-worktree.ts）的公开契约：
//
//   interface WorktreeDeps {
//     client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal">;
//     dispatch: Pick<HerdrDispatchPort, "runTerminal" | "removeTerminal">;
//   }
//   // machine：目标设备。"m1" = 主控机本机（execOnMachine 带 onLocalCore: true）；
//   //          其他值 = herdr-core 设备名（execOnMachine 带 machineName，runTerminal 带 on）。
//   provisionWorkGroupWorktree(deps: WorktreeDeps, input: {
//     machine: string;
//     repoPath: string;      // 目标设备上的克隆目录（由调用方按该设备的工作副本根推导，模块里不写死路径）
//     originUrl: string;     // 与已有克隆的 origin 按 normalizeGitRemoteUrl 比对（HTTPS / SSH 等价）
//     worktreePath: string;  // 目标设备上新 worktree 的目录
//     branch: string;
//     base: { kind: "new_branch"; baseRef: string }   // 从默认基线（如 origin/main）新开分支
//         | { kind: "remote_branch" };                // 掉线换机接续：从远程已有同名分支拉起
//   }): Promise<{ ok: true; worktreePath: string; branch: string } | { ok: false; reason: string; message: string }>;
//   // 失败返回 ok: false 或直接抛错都算失败。
//
//   cleanupWorkGroupWorktree(deps: WorktreeDeps, input: {
//     machine: string; repoPath: string; worktreePath: string; force?: boolean;
//   }): Promise<{ status: "removed" | "dirty_preserved" | "already_absent"; worktreePath: string }>;
//
// git 一律以 argv 数组交给 execOnMachine / runTerminal（argv[0] 为 git），不经任何 shell。
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import type { HerdrRemoveParams, HerdrWaitParams } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrClientPort, type HerdrExecResult, type HerdrRunParams, type RemoteExecParams } from "../adapters/herdr-types.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const MODULE = "./work-group-worktree.ts";
type Fn = (...args: unknown[]) => Promise<unknown>;
async function load(name: string): Promise<Fn> {
  const url = new URL(MODULE, import.meta.url);
  if (!existsSync(url)) throw new Error(`#819 待实现：apps/server/src/service/work-group-worktree.ts 还不存在（缺 ${name}）`);
  const mod: unknown = await import(url.href);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : undefined;
  if (typeof fn !== "function") throw new Error(`${name} 没有从 ${MODULE} 导出`);
  return async (...args) => { const out: unknown = await Promise.resolve(Reflect.apply(fn, undefined, args)); return out; };
}
// ─────────────────────────────────────────

const ROOT = "/srv/orca-data/work";
const REPO = `${ROOT}/repos/widget`;
const TREE = `${ROOT}/trees/wg-819-a1b2c3-worker`;
const HTTPS = "https://github.com/acme/widget.git";
const SSH = "git@github.com:Acme/Widget.git";
const REMOTE = "devbox";
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "cmd"]);
const VALUE_OPTS = new Set(["-b", "-B", "--orphan", "--reason", "--depth", "--filter", "--branch", "-o", "--origin", "-c", "--config", "--reference", "--template", "-j", "--jobs", "--separate-git-dir", "-u", "--upload-pack"]);

interface Repo { readonly origin: string; readonly branches: Map<string, string> }
interface Tree { readonly repo: string; readonly branch: string; readonly start: string; readonly dirty: boolean }
interface Device { readonly repos: Map<string, Repo>; readonly trees: Map<string, Tree> }
interface Reply { readonly code: number | null; readonly stdout?: string; readonly stderr?: string; readonly timedOut?: boolean }
interface GitCall { readonly dir: string | undefined; readonly sub: string; readonly args: readonly string[] }
type Call = { readonly kind: "exec"; readonly p: RemoteExecParams } | { readonly kind: "run"; readonly p: HerdrRunParams; readonly address: string }
  | { readonly kind: "wait"; readonly p: HerdrWaitParams } | { readonly kind: "remove"; readonly p: HerdrRemoveParams };

interface WorldOpts { readonly remoteBranches?: readonly string[]; readonly cloneExecTimesOut?: boolean; readonly terminalCloneExit?: number }
interface World { readonly devices: Map<string, Device>; readonly remoteBranches: ReadonlySet<string>; readonly opts: WorldOpts; readonly log: Call[]; readonly pending: Map<string, () => boolean> }

const ok = (stdout = ""): Reply => ({ code: 0, stdout });
const fail = (code = 128, stderr = "fatal: simulated failure"): Reply => ({ code, stderr });

const newDevice = (): Device => ({ repos: new Map(), trees: new Map() });
/** 只预建 m1 与 devbox 两台；打到别的设备名上的写入直接丢掉（等于找错了设备）。 */
const device = (world: World, name: string): Device => world.devices.get(name) ?? newDevice();

function splitGit(argv: readonly string[], cwd: string | undefined): GitCall | null {
  const gitIdx = argv.findIndex((t) => basename(t) === "git");
  if (gitIdx < 0) return null;
  let dir = cwd;
  let i = gitIdx + 1;
  for (let t = argv[i]; t?.startsWith("-") === true; t = argv[i]) {
    if (t === "-C") dir = argv[i + 1];
    if (t.startsWith("--git-dir=")) dir = t.slice("--git-dir=".length).replace(/\/\.git$/u, "");
    i += t === "-C" || t === "-c" ? 2 : 1;
  }
  return { dir, sub: argv[i] ?? "", args: argv.slice(i + 1) };
}

function positionals(args: readonly string[]): { readonly opts: Map<string, string>; readonly pos: string[] } {
  const opts = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i] ?? "";
    if (t === "--") { pos.push(...args.slice(i + 1)); break; }
    if (!t.startsWith("-")) { pos.push(t); continue; }
    const [key = t, inline] = t.split("=", 2);
    const takesValue = VALUE_OPTS.has(key) && inline === undefined;
    opts.set(key, takesValue ? (args[i + 1] ?? "") : (inline ?? ""));
    if (takesValue) i += 1;
  }
  return { opts, pos };
}

const normRef = (ref: string): string => ref.replace(/^refs\/remotes\//u, "").replace(/^remotes\//u, "").replace(/^refs\/heads\//u, "");

function refExists(world: World, repo: Repo, ref: string): boolean {
  const r = normRef(ref);
  return r.startsWith("origin/") ? world.remoteBranches.has(r.slice("origin/".length)) : r === "HEAD" || repo.branches.has(r);
}

function addTarget(world: World, repo: Repo, named: string | undefined, commitish: string | undefined): { branch: string; start: string } | null {
  const start = normRef(commitish ?? "HEAD");
  if (named !== undefined) return refExists(world, repo, start) ? { branch: named, start: repo.branches.get(start) ?? start } : null;
  if (commitish === undefined) return null;
  if (repo.branches.has(start)) return { branch: start, start: repo.branches.get(start) ?? start };
  return world.remoteBranches.has(start) ? { branch: start, start: `origin/${start}` } : null;
}

function worktreeCmd(world: World, dev: Device, call: GitCall, repo: Repo): Reply {
  const [action = "", ...rest] = call.args;
  const { opts, pos } = positionals(rest);
  const path = pos[0];
  if (action === "list") return ok([...dev.trees].map(([p, t]) => `worktree ${p}\nbranch refs/heads/${t.branch}\n`).join("\n"));
  if (action === "prune") return ok();
  if (path === undefined) return fail();
  if (action === "remove") {
    const tree = dev.trees.get(path);
    if (tree === undefined) return fail(128, `fatal: '${path}' is not a working tree`);
    if (tree.dirty && !opts.has("--force") && !opts.has("-f")) return fail(128, `fatal: '${path}' contains modified or untracked files, use --force to delete it`);
    dev.trees.delete(path);
    return ok();
  }
  const target = action === "add" && !dev.trees.has(path) ? addTarget(world, repo, opts.get("-b") ?? opts.get("-B"), pos[1]) : null;
  if (target === null) return fail();
  repo.branches.set(target.branch, target.start);
  dev.trees.set(path, { repo: call.dir ?? "", branch: target.branch, start: target.start, dirty: false });
  return ok();
}

function cloneInto(dev: Device, args: readonly string[]): boolean {
  const [url, dir] = positionals(args).pos;
  if (url === undefined || dir === undefined || dev.repos.has(dir)) return false;
  dev.repos.set(dir, { origin: url, branches: new Map([["main", "origin/main"]]) });
  return true;
}

function originCmd(repo: Repo, call: GitCall): Reply | null {
  if (call.sub === "remote") return ok(call.args.includes("-v") ? `origin\t${repo.origin} (fetch)\norigin\t${repo.origin} (push)` : repo.origin);
  if (call.sub === "config") return ok(call.args.some((a) => a.startsWith("remote.origin.url")) ? repo.origin : "");
  if (call.sub === "ls-remote" && call.args.includes("--get-url")) return ok(repo.origin);
  return null;
}

function lsRemote(world: World, args: readonly string[]): Reply {
  const { opts, pos } = positionals(args);
  const wanted = pos.slice(1).map(normRef);
  const hits = [...world.remoteBranches].filter((b) => wanted.length === 0 || wanted.includes(b));
  if (hits.length === 0 && opts.has("--exit-code")) return fail(2);
  return ok(hits.map((b) => `0123abcd\trefs/heads/${b}`).join("\n"));
}

function branchCmd(world: World, repo: Repo, args: readonly string[]): Reply {
  const { opts, pos } = positionals(args);
  const [name, start] = pos;
  if (name !== undefined && start !== undefined && pos.length === 2) return refExists(world, repo, start) ? (repo.branches.set(name, normRef(start)), ok()) : fail();
  if (opts.has("-r") || opts.has("--remotes")) return ok([...world.remoteBranches].map((b) => `  origin/${b}`).join("\n"));
  return ok(pos.filter((b) => repo.branches.has(b)).join("\n"));
}

function refCmd(world: World, repo: Repo, call: GitCall): Reply {
  const origin = originCmd(repo, call);
  if (origin !== null) return origin;
  if (call.sub === "ls-remote") return lsRemote(world, call.args);
  if (call.sub === "branch") return branchCmd(world, repo, call.args);
  const { opts, pos } = positionals(call.args);
  const verifying = pos.length > 0 && (call.sub === "show-ref" || opts.has("--verify"));
  if (verifying) return pos.every((r) => refExists(world, repo, r)) ? ok("0123abcd") : fail(1);
  return ok(opts.has("--show-toplevel") ? (call.dir ?? "") : "true");
}

function gitReply(world: World, dev: Device, call: GitCall): Reply {
  if (call.sub === "clone") return world.opts.cloneExecTimesOut === true ? { code: null, timedOut: true } : cloneInto(dev, call.args) ? ok() : fail();
  if (call.sub === "check-ref-format" || call.sub === "version") return ok(positionals(call.args).pos.at(-1) ?? "");
  const dir = call.dir ?? "";
  const tree = dev.trees.get(dir);
  const repoPath = tree?.repo ?? dir;
  const repo = dev.repos.get(repoPath);
  if (repo === undefined) return call.sub === "ls-remote" ? lsRemote(world, call.args) : fail(128, `fatal: cannot change to '${dir}': No such file or directory`);
  if (call.sub === "status") return ok(tree?.dirty === true ? " M src/app.ts\n?? notes.txt\n" : "");
  if (call.sub === "fetch") return ok();
  if (call.sub === "worktree") return worktreeCmd(world, dev, { ...call, dir: repoPath }, repo);
  return refCmd(world, repo, call);
}

function otherReply(dev: Device, argv: readonly string[]): Reply {
  const bin = basename(argv[0] ?? "");
  const target = argv.slice(1).find((a) => a.startsWith("/"));
  const known = [...dev.repos.keys(), ...dev.trees.keys()];
  if (["test", "[", "ls", "stat"].includes(bin)) return { code: target !== undefined && known.some((k) => k === target || k.startsWith(`${target}/`)) ? 0 : 1 };
  if (bin === "rm") for (const a of argv) dev.trees.delete(a);
  return ok();
}

const execResult = (r: Reply): HerdrExecResult => fakeHcExecResult({ code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.timedOut === true });

type FakePorts = Pick<HerdrClientPort, "execOnMachine" | "waitTerminal"> & Pick<HerdrDispatchPort, "runTerminal" | "removeTerminal">;

function fakePorts(world: World): { readonly client: FakePorts; readonly dispatch: FakePorts } {
  const ports: FakePorts = {
    execOnMachine: (p) => {
      world.log.push({ kind: "exec", p });
      const dev = device(world, p.onLocalCore === true ? "m1" : p.machineName);
      const call = splitGit(p.argv, p.cwd);
      return Promise.resolve(execResult(call === null ? otherReply(dev, p.argv) : gitReply(world, dev, call)));
    },
    runTerminal: (p) => {
      const address = p.on === undefined ? "t9" : `${p.on}/t9`;
      world.log.push({ kind: "run", p, address });
      const call = splitGit(p.argv, p.cwd);
      const dev = device(world, p.on ?? "m1");
      world.pending.set(address, () => (world.opts.terminalCloneExit ?? 0) === 0 && call?.sub === "clone" && cloneInto(dev, call.args));
      return Promise.resolve(HerdrTerminalSchema.parse({ address, argv: [...p.argv], cwd: p.cwd ?? ROOT, state: "live", created_ms: 0 }));
    },
    waitTerminal: (p) => {
      world.log.push({ kind: "wait", p });
      return Promise.resolve({ terminal: p.terminal, ended: true, reason: "exit", exit_code: world.pending.get(p.terminal ?? "")?.() === true ? 0 : 128 });
    },
    removeTerminal: (p) => Promise.resolve({ removed: p.terminal }).finally(() => world.log.push({ kind: "remove", p })),
  };
  return { client: ports, dispatch: ports };
}

/** seed：目标设备上预置一份 REPO 克隆（origin 为给定写法），trees 为已登记 worktree 路径 → 是否有未提交改动。 */
interface Seed { readonly machine: string; readonly origin: string; readonly trees?: Readonly<Record<string, boolean>> }

async function setup(fnName: string, opts: WorldOpts = {}, seed?: Seed): Promise<{ readonly fn: Fn; readonly world: World; readonly ports: ReturnType<typeof fakePorts> }> {
  const fn = await load(fnName);
  const world: World = { devices: new Map([["m1", newDevice()], [REMOTE, newDevice()]]), remoteBranches: new Set(opts.remoteBranches ?? ["main"]), opts, log: [], pending: new Map() };
  const dev = seed === undefined ? undefined : device(world, seed.machine);
  dev?.repos.set(REPO, { origin: seed?.origin ?? "", branches: new Map([["main", "origin/main"]]) });
  for (const [path, dirty] of Object.entries(seed?.trees ?? {})) dev?.trees.set(path, { repo: REPO, branch: "feat/819-old", start: "origin/main", dirty });
  return { fn, world, ports: fakePorts(world) };
}

const execs = (world: World): RemoteExecParams[] => world.log.flatMap((c) => (c.kind === "exec" ? [c.p] : []));
const gitCalls = (world: World): GitCall[] => execs(world).flatMap((p) => { const g = splitGit(p.argv, p.cwd); return g === null ? [] : [g]; });
const idxOf = (world: World, pred: (c: Call) => boolean): number => world.log.findIndex(pred);
const gitOf = (c: Call): GitCall | null => (c.kind === "exec" ? splitGit(c.p.argv, c.p.cwd) : null);
const isGitSub = (c: Call, sub: string, action?: string): boolean => gitOf(c)?.sub === sub && (action === undefined || gitOf(c)?.args[0] === action);
const usesShell = (argv: readonly string[]): boolean => {
  const gitAt = argv.findIndex((t) => basename(t) === "git");
  return argv.slice(0, gitAt < 0 ? argv.length : gitAt).some((t) => SHELLS.has(basename(t)));
};

async function outcome(run: () => Promise<unknown>): Promise<{ readonly ok: boolean; readonly value: unknown }> {
  try {
    const value = await run();
    return { ok: !(typeof value === "object" && value !== null && Reflect.get(value, "ok") === false), value };
  } catch (err: unknown) {
    return { ok: false, value: err };
  }
}

const provisionInput = (machine: string, extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  machine, repoPath: REPO, originUrl: HTTPS, worktreePath: TREE, branch: "feat/819-x", base: { kind: "new_branch", baseRef: "origin/main" }, ...extra,
});

const onRemote = (world: World): boolean => execs(world).every((p) => p.machineName === REMOTE && p.onLocalCore !== true);
const treeAt = (world: World, machine: string, path = TREE): Tree | undefined => device(world, machine).trees.get(path);
const removeCalls = (world: World): GitCall[] => gitCalls(world).filter((g) => g.sub === "worktree" && g.args[0] === "remove");

describe("#819 第 1 条 跨设备克隆 / 拉取", () => {
  it("#819 第 1 条 远端设备已有同源克隆（SSH 写法 ≡ HTTPS 写法）→ 只在该设备 git fetch origin，不重新 clone，并从默认基线新开分支建 worktree", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree", {}, { machine: REMOTE, origin: SSH });
    expect(await outcome(() => fn(ports, provisionInput(REMOTE)))).toMatchObject({ ok: true });
    expect(onRemote(world)).toBe(true);
    expect(gitCalls(world).some((g) => g.sub === "fetch" && g.dir === REPO && g.args.includes("origin"))).toBe(true);
    expect(gitCalls(world).some((g) => g.sub === "clone")).toBe(false);
    expect(world.log.some((c) => c.kind === "run")).toBe(false);
    expect(treeAt(world, REMOTE)).toMatchObject({ branch: "feat/819-x", start: "origin/main" });
  });

  it("#819 第 1 条 主控机本机 m1 缺克隆 → execOnMachine 带 onLocalCore: true 执行 git clone <originUrl> <repoPath>（timeout ≤ 600 秒），再建 worktree", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree");
    expect(await outcome(() => fn(ports, provisionInput("m1")))).toMatchObject({ ok: true });
    expect(execs(world).every((p) => p.onLocalCore === true && p.timeoutSeconds <= 600)).toBe(true);
    expect(gitCalls(world).filter((g) => g.sub === "clone").map((g) => positionals(g.args).pos)).toEqual([[HTTPS, REPO]]);
    expect(world.log.some((c) => c.kind === "run")).toBe(false);
    expect(device(world, "m1").repos.get(REPO)?.origin).toBe(HTTPS);
    expect(treeAt(world, "m1")).toMatchObject({ branch: "feat/819-x", start: "origin/main" });
  });

  it("#819 第 1 条 远端 git clone 经 execOnMachine 超时 → 改在该设备开临时终端 runTerminal(on) 跑 git clone，waitTerminal 等完后 removeTerminal 清掉，再建 worktree", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree", { cloneExecTimesOut: true });
    expect(await outcome(() => fn(ports, provisionInput(REMOTE)))).toMatchObject({ ok: true });
    const run = world.log.find((c) => c.kind === "run");
    expect(run?.p.on).toBe(REMOTE);
    expect(usesShell(run?.p.argv ?? [])).toBe(false);
    const runGit = run === undefined ? null : splitGit(run.p.argv, run.p.cwd);
    expect(runGit === null ? null : [runGit.sub, ...positionals(runGit.args).pos]).toEqual(["clone", HTTPS, REPO]);
    const order = [idxOf(world, (c) => isGitSub(c, "clone")), idxOf(world, (c) => c.kind === "run"),
      idxOf(world, (c) => c.kind === "wait" && c.p.terminal === "devbox/t9"), idxOf(world, (c) => c.kind === "remove" && c.p.terminal === "devbox/t9")];
    expect(order.every((n, i) => n >= 0 && (i === 0 || n > (order[i - 1] ?? 0)))).toBe(true);
    expect(idxOf(world, (c) => isGitSub(c, "worktree", "add"))).toBeGreaterThan(order[2] ?? Infinity);
    expect(treeAt(world, REMOTE)).toMatchObject({ branch: "feat/819-x", start: "origin/main" });
  });

  it("#819 第 1 条 临时终端里的 git clone 失败 → 不报成功、照样 removeTerminal 清掉临时终端、不建 worktree", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree", { cloneExecTimesOut: true, terminalCloneExit: 128 });
    expect((await outcome(() => fn(ports, provisionInput(REMOTE)))).ok).toBe(false);
    expect(world.log.some((c) => c.kind === "remove" && c.p.terminal === "devbox/t9")).toBe(true);
    expect(device(world, REMOTE).trees.size).toBe(0);
  });
});

describe("#819 第 1 条 独立分支 worktree 与防注入", () => {
  it("#819 第 1 条 掉线换机接续 → 在新设备从远程已有同名分支拉起 worktree，而不是从默认基线新开", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree", { remoteBranches: ["main", "feat/819-resume"] }, { machine: REMOTE, origin: HTTPS });
    const input = provisionInput(REMOTE, { branch: "feat/819-resume", base: { kind: "remote_branch" } });
    expect(await outcome(() => fn(ports, input))).toMatchObject({ ok: true });
    expect(treeAt(world, REMOTE)).toMatchObject({ branch: "feat/819-resume", start: "origin/feat/819-resume" });
  });

  it("#819 第 1 条 originUrl / 分支名 / 路径只经 argv 传：不起任何 shell；带空格、;、$()、反引号的值要么原样落到 git 参数里，要么整单拒绝", async () => {
    const { fn, world, ports } = await setup("provisionWorkGroupWorktree");
    const weird = { originUrl: "https://github.com/acme/widget;touch-pwned.git", worktreePath: `${ROOT}/trees/a b $(touch pwned)`, branch: "feat/819;touch-pwned`id`" };
    const result = await outcome(() => fn(ports, provisionInput(REMOTE, weird)));
    expect(world.log.flatMap((c) => (c.kind === "exec" || c.kind === "run" ? [c.p.argv] : [])).some(usesShell)).toBe(false);
    expect(result.ok ? treeAt(world, REMOTE, weird.worktreePath)?.branch : "rejected").toBe(result.ok ? weird.branch : "rejected");
  });
});

describe("#819 第 2 条 解散时安全清理已登记 worktree", () => {
  it("#819 第 2 条 干净的 worktree → 先在目标设备 git status --porcelain，再 git worktree remove <path>（不带 --force），返回 removed", async () => {
    const { fn, world, ports } = await setup("cleanupWorkGroupWorktree", {}, { machine: REMOTE, origin: HTTPS, trees: { [TREE]: false } });
    expect(await fn(ports, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).toMatchObject({ status: "removed" });
    expect(treeAt(world, REMOTE)).toBeUndefined();
    expect(onRemote(world)).toBe(true);
    const statusAt = idxOf(world, (c) => c.kind === "exec" && isGitSub(c, "status") && c.p.argv.some((a) => a.startsWith("--porcelain")));
    expect(statusAt >= 0 && idxOf(world, (c) => isGitSub(c, "worktree", "remove")) > statusAt).toBe(true);
    expect(removeCalls(world).map((g) => positionals(g.args.slice(1)))).toEqual([{ opts: new Map(), pos: [TREE] }]);
  });

  it("#819 第 2 条 有未提交改动且没传 force（或 force: false）→ 绝不删除，返回 dirty_preserved", async () => {
    const { fn, world, ports } = await setup("cleanupWorkGroupWorktree", {}, { machine: REMOTE, origin: HTTPS, trees: { [TREE]: true } });
    expect(await fn(ports, { machine: REMOTE, repoPath: REPO, worktreePath: TREE })).toMatchObject({ status: "dirty_preserved" });
    expect(await fn(ports, { machine: REMOTE, repoPath: REPO, worktreePath: TREE, force: false })).toMatchObject({ status: "dirty_preserved" });
    expect(treeAt(world, REMOTE)).toMatchObject({ dirty: true });
    expect(gitCalls(world).some((g) => g.sub === "status" && g.dir === TREE)).toBe(true);
    expect(execs(world).some((p) => basename(p.argv[0] ?? "") === "rm" || p.argv.includes("--force") || p.argv.includes("-f"))).toBe(false);
  });

  it("#819 第 2 条 显式 force: true → git worktree remove --force <path>，有改动也清掉", async () => {
    const { fn, world, ports } = await setup("cleanupWorkGroupWorktree", {}, { machine: REMOTE, origin: HTTPS, trees: { [TREE]: true } });
    expect(await fn(ports, { machine: REMOTE, repoPath: REPO, worktreePath: TREE, force: true })).toMatchObject({ status: "removed" });
    expect(treeAt(world, REMOTE)).toBeUndefined();
    expect(removeCalls(world).some((g) => g.args.includes(TREE) && (g.args.includes("--force") || g.args.includes("-f")))).toBe(true);
  });

  it("#819 第 2 条 路径已不存在 → 幂等返回 already_absent，不报错；连调两次结果一样", async () => {
    const { fn, world, ports } = await setup("cleanupWorkGroupWorktree", {}, { machine: "m1", origin: HTTPS });
    const input = { machine: "m1", repoPath: REPO, worktreePath: TREE };
    expect(await fn(ports, input)).toMatchObject({ status: "already_absent" });
    expect(await fn(ports, input)).toMatchObject({ status: "already_absent" });
    expect(execs(world).every((p) => p.onLocalCore === true)).toBe(true);
    expect(device(world, "m1").repos.has(REPO)).toBe(true);
  });
});
