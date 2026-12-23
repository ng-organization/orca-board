// 桌面工人注册表验收夹具：真后台（startServer）+ #805 假 herdr-core，只经 HTTP 解散；每台假设备（m1、box2）在测试临时目录里
// 各有一棵自己的目录：家目录、注册表、真 git 仓库与工作目录。后台经 machine.exec / file.write 发来的命令在这棵目录里真跑
// （HOME、TMPDIR 都指进来），命令里出现这棵目录以外的路径就拒绝（退出 1，记进 refused）。
//
// 测试约定的入口（见小单评论「测试约定的入口」）：StartServerOptions.desktopRegistryPath?: (machineName: string) => string，
// 按 herdr-core 设备名（主控机为 "m1"）给出那台机器上注册表的绝对路径；锁文件是它同目录的 gemini-ui.lock。
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { RunningServer } from "../index.ts";
import type { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { SETTLE, boot, call, createHarness, okJson, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";
import { HOOK_DIR_ENV, REGISTRY_FILE, installRegistryHooks, type RegistryHookPaths } from "./work-groups-disband-desktop-registry-hooks-test-fixture.ts";
import { readRealFile, runLocalCommand, writeRealFile } from "./work-groups-gc-sweep-test-fixture.ts";
import { createReapWorld, type ReapWorld } from "./work-groups-reap-git-test-fixture.ts";
import { createFakeGithub } from "./work-groups-reap-github-test-fixture.ts";

type HostName = "m1" | "box2";
type FailureMode = "throw" | "exit" | "timeout";
const MACHINE_CODES: Readonly<Record<HostName, string>> = { m1: LOCAL_MACHINE_CODE, box2: "m2" };
const RUNNABLE = new Set([
  "git", "test", "[", "sh", "bash", "python3", "lockf", "flock", "env", "printenv", "cat", "mv", "cp", "ln", "rm", "rmdir", "mkdir", "mktemp", "chmod",
  "stat", "readlink", "realpath", "dirname", "basename", "ls", "find", "pwd", "cmp", "tee", "touch", "true", "echo", "printf", "uname", "id",
]);
const SYSTEM_PATH = /^\/(?:(?:usr\/)?bin\/[\w.-]+|dev\/(?:null|stdin|stdout|stderr|fd\/\d+))$/u;
const ACCOUNT_LOOKUP = /getpwuid|getpwnam|getent|dscl/u;
const COMMAND_SECONDS = 20;

const RegistryDocSchema = z.looseObject({ updated_at: z.unknown(), projects: z.record(z.string(), z.unknown()) });
const DisbandSchema = z.looseObject({
  disbanded: z.boolean(), worktrees: z.array(z.looseObject({ worktreePath: z.string(), status: z.string() })),
});
const RosterSchema = z.looseObject({ worktrees: z.array(z.unknown()).default([]) });

/** 一台假设备：自己的一棵目录。 */
class RegistryHost {
  readonly name: HostName;
  readonly dir: string;
  readonly registryPath: string;
  /** 默认位置：这台假设备家目录下的 .agent-desktop。 */
  readonly defaultPath: string;
  readonly control: string;
  private readonly branches: readonly string[];
  private readonly hooks: RegistryHookPaths;
  private createdWorld: ReapWorld | null = null;

  constructor(base: string, name: HostName, branches: readonly string[]) {
    this.name = name;
    this.branches = branches;
    this.dir = join(base, `host-${name}`);
    this.registryPath = join(this.dir, "registry", REGISTRY_FILE);
    this.defaultPath = join(this.dir, "home", ".agent-desktop", REGISTRY_FILE);
    this.control = join(this.dir, "control");
    for (const dir of [this.control, join(this.dir, "home"), join(this.dir, "tmp")]) mkdirSync(dir, { recursive: true });
    this.hooks = installRegistryHooks(this.dir);
  }

  /** 这台设备上的真 git 仓库与工作目录，分支都已合入、都推过；用到才建，免得每条用例都为没用到的设备建一套。 */
  get world(): ReapWorld {
    this.createdWorld ??= createReapWorld(this.dir, this.branches.map((branch) => ({ branch, kind: "merged" })));
    return this.createdWorld;
  }

  /** 写一份注册表：每个工作目录一条，外加程序不认识的字段。返回写入的原文。 */
  seed(keys: readonly string[], path: string = this.registryPath): string {
    const projects = Object.fromEntries(keys.map((key, index) => [key, { window_id: index + 7, title: `worker é ${basename(key)}`, extra: { unknown: [1, null, true] } }]));
    return this.seedRaw(`${JSON.stringify({ version: 3, updated_at: "2026-12-01T00:00:00Z", future_field: { nested: ["ü", null] }, projects }, null, 2)}\n`, path);
  }

  seedRaw(text: string, path: string = this.registryPath): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    return text;
  }

  raw(path: string = this.registryPath): string {
    return readFileSync(path, "utf8");
  }

  keys(path: string = this.registryPath): readonly string[] {
    return Object.keys(parseJson(this.raw(path), RegistryDocSchema).projects).sort();
  }

  /** 给注册表现在这个文件多留一个硬链接：之后是改名替换，旧内容还在；是就地改写，旧内容跟着变。 */
  linkOriginal(): string {
    const kept = join(this.control, "original.json");
    linkSync(this.registryPath, kept);
    return kept;
  }

  marked(name: string): boolean {
    return existsSync(join(this.control, name));
  }

  mark(name: string, content = ""): void {
    writeFileSync(join(this.control, name), content, "utf8");
  }

  /** 外部脚本：add 拿锁加一条；hold 占住锁，有 key 时等被测命令来拿锁再加一条放手，没有 key 时等 release-lock。 */
  runWriter(mode: "add" | "hold", key: string, control: string = this.control): Promise<HerdrExecResult> {
    return runLocalCommand(["python3", this.hooks.writer, mode, this.registryPath, control, key], this.dir, COMMAND_SECONDS);
  }

  run(params: RemoteExecParams): Promise<HerdrExecResult> {
    const env = [
      `HOME=${join(this.dir, "home")}`, `TMPDIR=${join(this.dir, "tmp")}`, `PATH=${this.hooks.binDir}${delimiter}${process.env["PATH"] ?? ""}`,
      `PYTHONPATH=${this.hooks.pythonDir}`, "PYTHONDONTWRITEBYTECODE=1", `${HOOK_DIR_ENV}=${this.control}`,
    ];
    const argv = ["env", ...env, ...params.argv];
    const cwd = params.cwd ?? join(this.dir, "home");
    if (params.inputBase64 === undefined) return runLocalCommand(argv, cwd, params.timeoutSeconds);
    const input = join(this.control, "stdin");
    writeFileSync(input, Buffer.from(params.inputBase64, "base64"));
    return runLocalCommand(["sh", "-c", 'input=$1; shift; exec "$@" <"$input"', "sh", input, ...argv], cwd, params.timeoutSeconds);
  }
}

function programOf(argv: readonly string[]): string {
  const [first = "", ...rest] = argv;
  if (basename(first) !== "env") return basename(first);
  return basename(rest.find((arg) => !arg.includes("=")) ?? "");
}

function outsidePath(text: string, root: string): string | null {
  if (ACCOUNT_LOOKUP.test(text)) return "account database lookup";
  const paths = [...text.matchAll(/(?<![^\s"'`=(:,<>])\/[A-Za-z0-9._][^\s"'`;,()<>|&]*/gu)].map((match) => match[0]);
  return paths.find((path) => path !== root && (!path.startsWith(`${root}/`) || path.includes("/../")) && !SYSTEM_PATH.test(path)) ?? null;
}

/** 解散期间按假设备真跑命令的 herdr-core 端口；解散以外的命令照 #805 假核心回空成功。 */
class RegistryCore {
  readonly refused: string[] = [];
  readonly ports: Pick<FakeWorkGroupCore, "client" | "dispatch">;
  /** 让某台设备除 git / test / gh 以外的命令和 file.write 全部失败。 */
  failure: { readonly machine: HostName; readonly mode: FailureMode } | null = null;
  /** `git worktree remove` 成功后立刻回调（工作目录路径按后台传来的原样）。 */
  afterWorktreeRemove: ((worktreePath: string) => void) | null = null;
  /** 头几条碰注册表的命令每跑完一条，就让外部脚本加一条；加完的键移进 `added`。 */
  readonly addBetweenCommands: string[] = [];
  readonly added: string[] = [];
  active = false;
  private readonly hosts: ReadonlyMap<string, RegistryHost>;

  constructor(base: FakeWorkGroupCore, hosts: readonly RegistryHost[]) {
    this.hosts = new Map(hosts.map((host) => [host.name, host]));
    this.ports = {
      client: {
        ...base.client,
        execOnMachine: (params) => (this.active ? this.exec(params) : base.client.execOnMachine(params)),
        readFile: async (params) => readRealFile(params, (await this.reachable(params.on)).dir),
      },
      dispatch: { ...base.dispatch, writeFile: async (params) => writeRealFile(params, (await this.reachable(params.on)).dir) },
    };
  }

  private host(name: string | undefined): RegistryHost {
    const host = this.hosts.get(name ?? LOCAL_MACHINE_CODE);
    if (host === undefined) throw new Error(`fixture has no machine ${String(name)}`);
    return host;
  }

  private reachable(on: string | undefined): Promise<RegistryHost> {
    const host = this.host(on);
    return this.failure?.machine === host.name ? Promise.reject(new Error("fixture: file transfer failed")) : Promise.resolve(host);
  }

  private async exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const host = this.host(params.onLocalCore === true ? LOCAL_MACHINE_CODE : params.machineName);
    const program = programOf(params.argv);
    if (program === "gh") return fakeHcExecResult(createFakeGithub(host.world.prs).answerGh(params.argv.slice(1)));
    if (!RUNNABLE.has(program)) return fakeHcExecResult();
    const text = [...params.argv, Buffer.from(params.inputBase64 ?? "", "base64").toString("utf8")].join("\n");
    const outside = outsidePath(text, host.dir);
    if (outside !== null) {
      this.refused.push(`${host.name}: ${outside}`);
      return fakeHcExecResult({ code: 1, stderr: `fixture refused a path outside the test directory: ${outside}\n` });
    }
    if (this.failure?.machine === host.name && !["git", "test", "["].includes(program)) return this.fail(this.failure.mode);
    const result = await host.run(params);
    if (program === "git" && params.argv.includes("remove") && result.code === 0) this.afterWorktreeRemove?.(params.argv.at(-1) ?? "");
    if (text.includes(dirname(host.registryPath))) await this.addExternally(host);
    return result;
  }

  private fail(mode: FailureMode): Promise<HerdrExecResult> {
    if (mode === "throw") return Promise.reject(new Error("fixture: machine.exec failed"));
    return Promise.resolve(fakeHcExecResult(mode === "exit" ? { code: 1, stderr: "fixture: command failed\n" } : { code: null, timedOut: true }));
  }

  private async addExternally(host: RegistryHost): Promise<void> {
    const key = this.addBetweenCommands.shift();
    if (key === undefined) return;
    const result = await host.runWriter("add", key, join(host.dir, "tmp"));
    if (result.code !== 0) throw new Error(`external writer failed: ${result.stderr.toString("utf8")}`);
    this.added.push(key);
  }
}

export interface RegistryHarness extends Harness {
  readonly m1: RegistryHost;
  readonly box2: RegistryHost;
  readonly fleet: RegistryCore;
  /** 后台记下的 warn：`<事件名> <字段 JSON>`。 */
  readonly warns: string[];
  readonly logger: ServerLogger;
}

/** 两台假设备，各按给的分支名建好工作目录。 */
export async function createRegistryHarness(branches: Partial<Readonly<Record<HostName, readonly string[]>>>): Promise<RegistryHarness> {
  const h = await createHarness();
  const base = realpathSync(h.root);
  const m1 = new RegistryHost(base, "m1", branches.m1 ?? []);
  const box2 = new RegistryHost(base, "box2", branches.box2 ?? []);
  const warns: string[] = [];
  const quiet = (): void => undefined;
  const logger: ServerLogger = {
    operation: quiet, usage: quiet, debug: quiet, info: quiet, error: quiet, registerRemoteMachines: quiet, getDroppedCount: () => 0,
    warn: (event, fields) => { warns.push(`${event} ${JSON.stringify(fields ?? {})}`); },
  };
  return { ...h, m1, box2, fleet: new RegistryCore(h.core, [m1, box2]), warns, logger };
}

/** 起一个隔离的后台（设了 ORCA_HOME）；`inject` 为假时不注入注册表路径。 */
export async function bootRegistry(h: RegistryHarness, inject = true): Promise<RunningServer> {
  const desktopRegistryPath = (machine: string): string => (machine === "box2" ? h.box2 : h.m1).registryPath;
  const extra = { logger: h.logger, ...(inject ? { desktopRegistryPath } : {}) };
  return (await boot(h, undefined, h.fleet.ports, extra)).server;
}

interface GroupWorktree {
  readonly host: RegistryHost;
  readonly branch: string;
  /** 登记进组文档的路径；默认就是真实路径。 */
  readonly path?: string;
  /** 登记的主仓库；默认是这台设备的真 git 仓库。工作目录本来就不在的用例用不到仓库，自己给一个就不必建。 */
  readonly repoPath?: string;
}

/** 开一个组，把工作目录登记进组文档，再经 HTTP 解散；断言解散成功、组文档已清。返回各工作目录的收尾状态。 */
export async function disbandGroupWith(
  h: RegistryHarness, server: RunningServer, worktrees: readonly GroupWorktree[],
): Promise<Readonly<Record<string, string>>> {
  const { groupId } = await startGroup(server);
  const doc = `owg-${groupId}`;
  const roster = RosterSchema.parse(h.core.readDoc(doc).value);
  h.core.writeDocDirect(doc, {
    ...roster,
    worktrees: worktrees.map(({ host, branch, path, repoPath }) => ({
      machineCode: MACHINE_CODES[host.name], branch, repoPath: repoPath ?? host.world.repoPath, worktreePath: path ?? host.world.worktreePath(branch),
    })),
  });
  h.warns.length = 0;
  h.fleet.active = true;
  const out = DisbandSchema.parse(okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "workGroups.disband"));
  h.fleet.active = false;
  expect(out.disbanded, "disband must still succeed").toBe(true);
  expect(h.core.readDoc(doc).value, "the group document must be gone").toBeNull();
  expect(h.fleet.refused, "commands must stay inside the fake machine directory").toEqual([]);
  return Object.fromEntries(out.worktrees.map((w) => [w.worktreePath, w.status]));
}

/** 去掉 updated_at（允许随写入更新）后的注册表内容，用来核对其余部分原样保留。 */
export function registryContent(text: string): Readonly<Record<string, unknown>> {
  return { ...parseJson(text, RegistryDocSchema), updated_at: null };
}

/** 从注册表原文里去掉 `removed` 这几条后应有的内容。 */
export function contentWithout(text: string, removed: readonly string[]): Readonly<Record<string, unknown>> {
  const doc = parseJson(text, RegistryDocSchema);
  return { ...doc, updated_at: null, projects: Object.fromEntries(Object.entries(doc.projects).filter(([key]) => !removed.includes(key))) };
}

export async function waitForMark(host: RegistryHost, name: string): Promise<void> {
  await vi.waitFor(() => { expect(host.marked(name), `${host.name}: ${name}`).toBe(true); }, SETTLE);
}
