// 验收测试夹具：升级后台以后，把正在跑的角色手里的 orca 换成新的。真后台（startServer）+ 假 herdr-core。
//
// 「升级」：同一个数据目录、同一个假核心，停掉后台再起。版本不改后台的，改角色手里的：停掉以后把它们目录里 orca 和凭证写着的
// 接口清单版本换成上一版的（agePast），正是升级前起的角色手里的样子。假设备上的文件见 work-groups-role-cli-disk-test-fixture.ts。
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { CONTRACT_VERSION, deriveLocalProjectId, parseJson } from "@orca-board/contract";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { MERGE_REMOTE } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { PROJECT_ID, findString } from "./work-group-api-test-fixture.ts";
import { LOCAL_CORE_ID, REMOTE_ID, toAddress } from "./work-group-core-test-fixture.ts";
import { mergeToml } from "./work-group-merge-test-fixture.ts";
import { AGY_MODELS, binding, call, createHarness, okJson, type Harness } from "./work-group-server-test-fixture.ts";
import { SpawnCore } from "./work-group-spawn-core-test-fixture.ts";
import { spawn, workerBody } from "./work-group-spawn-test-fixture.ts";
import { MASTER, RoleDisk, machineOf, type FileFace } from "./work-groups-role-cli-disk-test-fixture.ts";

/** 上一版后台的接口清单版本。 */
const PREVIOUS_VERSION = "v1-0123456789abcdef";
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const SETTLE = { timeout: 1_500, interval: 15 } as const;

export interface RefreshHarness extends Harness {
  readonly spawn: SpawnCore;
  readonly disk: RoleDisk;
  readonly home: string;
}

export async function createRefreshHarness(): Promise<RefreshHarness> {
  const h = await createHarness();
  const inner = new SpawnCore(h.core);
  const home = join(h.root, "home");
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  const toml = [mergeToml(), AGY_MODELS, ...[LOCAL_CORE_ID, REMOTE_ID].map((id) => binding(id, "agy-helium", "agy_swap", "1"))];
  writeFileSync(join(home, "config", "orchestration.toml"), `${toml.join("\n")}\n`, "utf8");
  return { ...h, spawn: inner, disk: new RoleDisk(inner, join(h.root, "disk")), home };
}

/** 终端都算在同一个本机项目下，不管从哪台、哪个目录问。 */
const TERMINAL_PROJECT = deriveLocalProjectId(MASTER, "/srv/work");
const RESOLVER: NonNullable<StartServerOptions["projectResolver"]> = {
  resolveProject: () => Promise.resolve({ kind: "local", id: TERMINAL_PROJECT, machineCode: MASTER, name: "work" }),
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? MERGE_REMOTE : null),
  clearCache: () => undefined,
};

const running = new Set<RunningServer>();

/** 放进 afterEach（在 runCleanups 之前）。 */
export async function stopServers(): Promise<void> {
  for (const server of running) await server.stop();
  running.clear();
}

/** 用同一个数据目录起后台。 */
export async function bootOn(h: RefreshHarness, extra: Partial<StartServerOptions> = {}): Promise<RunningServer> {
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: h.home, ORCA_PORT: "0" }, homeDir: h.home },
    herdrClient: h.disk.client, herdrDispatch: h.disk.dispatch, sessionLocator: NO_SESSIONS, boardDistDir: "", projectResolver: RESOLVER, ...extra,
  });
  running.add(server);
  return server;
}

export async function shutDown(h: RefreshHarness, server: RunningServer): Promise<void> {
  running.delete(server);
  await server.stop();
  h.core.detach();
  h.disk.mend();
}

/** 停掉后台，并把 `roles` 手里的换成上一版后台写下的样子。 */
export async function retire(h: RefreshHarness, server: RunningServer, roles: readonly Pick<Role, "machine" | "dir">[]): Promise<void> {
  await shutDown(h, server);
  for (const { machine, dir } of roles) {
    for (const file of h.disk.tree(machine, dir) ?? []) {
      if (file.text.includes(CONTRACT_VERSION)) h.disk.put(machine, file.path, file.text.replaceAll(CONTRACT_VERSION, PREVIOUS_VERSION), file.mode);
    }
  }
}

/** 一个正在跑的角色：在哪台、目录在哪、终端地址、显示名、起它时的环境变量。 */
export interface Role {
  readonly machine: string;
  readonly address: string;
  readonly name: string;
  readonly dir: string;
  readonly orca: string;
  readonly argv: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}

export function roleNamed(h: RefreshHarness, name: string): Role {
  const run = h.spawn.started().find((r) => r.params.labels?.["orca.name"] === name);
  if (run === undefined) throw new Error(`no terminal.run named ${name}`);
  const env = run.params.env ?? {};
  const dir = (env["PATH"] ?? "").split(":")[0] ?? "";
  return {
    machine: machineOf(run.params.on), address: run.address, name, dir, orca: posix.join(dir, "orca"),
    argv: run.params.argv, labels: run.params.labels ?? {}, env,
  };
}

export async function startLead(h: RefreshHarness, server: RunningServer, name = "lead-one"): Promise<Role & { readonly groupId: string }> {
  const res = await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber: 123456, name });
  const groupId = findString(okJson(res, "workGroups.start"), /^wg-123456-[a-z0-9]{6}$/u) ?? "";
  return { ...roleNamed(h, name), groupId };
}

export async function startDispatcher(h: RefreshHarness, server: RunningServer, name = "dispatch-one"): Promise<Role> {
  okJson(await call(server, "POST", "/work-groups/dispatch", { projectId: PROJECT_ID, event: "Issue approved.", name }), "workGroups.dispatch");
  return roleNamed(h, name);
}

export async function startWorker(h: RefreshHarness, server: RunningServer, groupId: string, name: string, machine: string): Promise<Role> {
  okJson(await spawn(server, groupId, workerBody({ name, machine })), `spawn ${name}`);
  return roleNamed(h, name);
}

export function orcaOf(h: RefreshHarness, role: Pick<Role, "machine" | "orca">): FileFace {
  const face = h.disk.face(role.machine, role.orca);
  if (face === null) throw new Error(`no orca at ${role.machine}:${role.orca}`);
  return face;
}

/** 手工摆一个角色终端：照 `labels` 和 `argv` 记，不经后台起，后台哪儿都没有它的记录。 */
export async function plantTerminal(h: RefreshHarness, id: string, labels: Readonly<Record<string, string>>, argv: readonly string[]): Promise<void> {
  await h.core.addTerminal(id, labels);
  const listed = await h.core.client.listTerminals(true);
  const record = listed.terminals.find((t) => t.address === toAddress(id));
  if (record === undefined) throw new Error(`fake core lost ${id}`);
  Object.assign(record, { argv: [...argv] });
}

/** 新起一个角色，看它手里那份：换好的必须跟这份一字不差。 */
export async function freshOrca(h: RefreshHarness, server: RunningServer, groupId: string): Promise<string> {
  return orcaOf(h, await startWorker(h, server, groupId, "fresh-one", MASTER)).text;
}

/** 等到这些角色手里的都变成 `text`。 */
export async function expectSwapped(h: RefreshHarness, roles: readonly Role[], text: string): Promise<void> {
  await vi.waitFor(() => {
    expect(roles.filter((role) => h.disk.face(role.machine, role.orca)?.text !== text).map((role) => role.name)).toEqual([]);
  }, SETTLE);
}

const RecentSchema = z.looseObject({ items: z.array(z.looseObject({ step: z.string(), summary: z.string(), count: z.number() })) });
type RecentError = z.infer<typeof RecentSchema>["items"][number];

export async function recentErrors(server: RunningServer): Promise<readonly RecentError[]> {
  return RecentSchema.parse(okJson(await call(server, "GET", "/board/recent-errors"), "board.recentErrors")).items;
}

/** 看板上的编号：m1:t101；远端 box2 在这里是 m2。 */
function boardId(role: Pick<Role, "machine" | "address">): string {
  return `${role.machine === MASTER ? MASTER : "m2"}:${role.address.slice(role.address.indexOf("/") + 1)}`;
}

export function mentions(text: string, role: Pick<Role, "machine" | "address" | "name">): boolean {
  return text.includes(role.name) || new RegExp(`${boardId(role)}(?!\\d)`, "u").test(text);
}

/** 等「最近错误」点到这个角色，返回点到它的那几条。 */
export async function reportedFor(server: RunningServer, role: Role): Promise<readonly RecentError[]> {
  return vi.waitFor(async () => {
    const items = (await recentErrors(server)).filter((item) => mentions(item.summary, role));
    expect(items.length, `recent errors should name ${role.name} or ${boardId(role)}`).toBeGreaterThan(0);
    return items;
  }, SETTLE);
}

/** 数据目录里后台写下的全部日志。 */
export function logText(h: RefreshHarness): string {
  return readdirSync(h.home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:log|jsonl)(?:\.\d+)?$/u.test(entry.name))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

export function tokenOf(h: RefreshHarness, role: Role): string {
  const face = h.disk.face(role.machine, posix.join(role.dir, "role-credential.json"));
  return parseJson(face?.text ?? "{}", z.looseObject({ token: z.string().min(20) })).token;
}

interface CliRun {
  readonly code: number;
  readonly output: string;
}

/** 在角色的终端里敲 orca：用它目录里现在那份、它自己的凭证；地址换成现在这个后台，hc 换成什么都不做的假的；`later` 是 PATH 靠后多放的一段。 */
export function runOrca(h: RefreshHarness, role: Role, server: RunningServer, args: readonly string[], later = "/usr/bin"): Promise<CliRun> {
  const bin = join(h.root, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const target = join(bin, "hc");
  const tmp = `${target}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, "#!/bin/sh\necho '{\"labels\":{}}'\n", { mode: 0o755 });
  renameSync(tmp, target);
  const dir = h.disk.real(role.machine, role.dir);
  const env = {
    ...role.env, PATH: `${dir}:${bin}:${dirname(process.execPath)}:${later}:/usr/bin:/bin`, HOME: h.root, HC_TERMINAL_ID: role.address.slice(role.address.indexOf("/") + 1),
    ORCA_TOKEN_FILE: h.disk.real(role.machine, role.env["ORCA_TOKEN_FILE"] ?? ""), ORCA_API_URL: `${server.baseUrl}/api`,
  };
  return new Promise((done) => {
    execFile(join(dir, "orca"), [...args], { env, cwd: h.root, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}\n${stderr}` });
    });
  });
}
