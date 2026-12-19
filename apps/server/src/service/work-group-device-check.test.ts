// 验收测试：#834（#746 M2）第 2–6 条——派活前目标设备安全与环境预检：hc 版本下限、防泄露替身（git / gh）完整性、
// gitleaks 钉定版本、私人词配置、gh 登录 / node / pnpm / Linux linger，以及「只缓存全过结果」的短时缓存。
// 纯内存：假的 execOnMachine / readFile 按 argv 回放「主控机 m1」与目标设备上的命令输出，时钟注入，不碰本机真实 herdr。
// 假客户端和真 HerdrClient 一样先过 assertRemoteExecCommandAllowed（第 1 条白名单），不放行就拒绝。设备名、路径、摘要全是假的。
//
// 待实现（apps/server/src/service/work-group-device-check.ts）的公开契约：
//
//   interface DevicePreflightDeps {
//     client: Pick<HerdrClientPort, "execOnMachine" | "readFile">;  // readFile 可选用，不用也行
//     expected: {
//       shimVersion: string;      // 主控机当前替身快照 manifest.json 的 version
//       shimDigest: string;       // 主控机当前 ORCA_BOARD_SHIM_DIGEST（64 位十六进制）
//       gitleaksVersion: string;  // 仓库钉定的 gitleaks 版本，如 "8.30.1"
//     };
//   }
//   checkTargetDevicePreflight(deps: DevicePreflightDeps, input: { machine: string }): Promise<DevicePreflightResult>;  // 不缓存
//   createWorkGroupDeviceChecker(deps: DevicePreflightDeps & { now: () => number; ttlMs?: number }):
//     { check(input: { machine: string }): Promise<DevicePreflightResult> };
//     // 只缓存 ok: true 的结果，按 machine 分开缓存 ttlMs；任何 ok: false 都不缓存，下次照常重查。
//
//   interface DevicePreflightResult {
//     ok: boolean;       // 所有检查项 status 都是 "pass" / "not_applicable" 时才为 true
//     machine: string;
//     checks: readonly { id: DeviceCheckId; status: "pass" | "fail" | "not_applicable"; message: string; fix?: string }[];
//     message?: string;  // ok: false 时的汇总说明
//   }
//   // 设备问题一律返回 ok: false（不抛错）；同一 id 可出现多次（如 hc_version 主控机、目标设备各一条）；
//   // 可以遇到第一项硬失败就停，但已报出的失败项必须是真正不过的那项。修法 / 原因写在该项任意字符串字段里都行。
//   // 检查项 id（ok: true 时这 7 项都要出现）：
//   //   hc_version                  主控机（onLocalCore: true）与目标设备（machineName）各跑 `hc --version`（或 -V），
//   //                               语义版本 >= 0.1.23；过旧 / 命令失败 / 解析不出时 fail，修法含 `hc machine update <设备名>`
//   //   leak_guard_shims            目标设备 PATH 里的 git、gh（`which <bin>` 或 `command -v <bin>` 解析出的文件）须是替身启动脚本：
//   //                               含 ORCA_BOARD_SHIM_DIGEST='<64 位十六进制>' 且等于 expected.shimDigest；快照目录 = 启动脚本
//   //                               exec 行里 .mjs 入口所在目录，其 manifest.json 可读、是合法 JSON、version 等于 expected.shimVersion；
//   //                               任一不符 fail，修法提示重装替身（node tools/install-shims.ts）
//   //   gitleaks                    目标设备 `gitleaks version`（也可用启动脚本 ORCA_BOARD_GITLEAKS_BIN 的绝对路径）输出
//   //                               去掉可选 v 前缀后须与 expected.gitleaksVersion 完全相同
//   //   private_words               启动脚本 ORCA_BOARD_PRIVATE_GITLEAKS 指向的私人词配置在目标设备上存在且可读
//   //   gh_auth                     目标设备 `gh auth status` 退出码 0；否则修法含 `gh auth login`
//   //   runtime                     目标设备 `node --version`、`pnpm --version` 都成功；缺哪个写明哪个
//   //   keeps_running_after_logout  `uname -s` 为 Linux 时 `loginctl show-user <用户> -p Linger` 须为 Linger=yes，否则 fail 且修法含
//   //                               `loginctl enable-linger`；Darwin 时 status 为 "not_applicable"（视为通过）
//   // 不提供任何跳过 / 绕过开关：输入或依赖里多塞 skip / force / bypass 之类字段也照样拒派。
//
// 假设备认得的命令（argv 原样直接执行，不经 shell；sh / bash -c 之类一律记违规）：
//   hc --version|-V；which <bin>；command -v <bin>；cat <path>；head … <path>；test|[ -r|-f|-e|-s <path> ]；uname [-s]；
//   id -un|-u；whoami；loginctl show-user <用户> -p Linger|--property=Linger [--value]；gitleaks version|--version；
//   gh auth status；node|pnpm --version|-v；以及 client.readFile({ path, on })（on 省略 = 主控机）。缺的程序 = exec 抛错。
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { assertRemoteExecCommandAllowed } from "../adapters/herdr-actions.ts";
import type { HerdrFileReadParams, HerdrFileReadResult } from "../adapters/herdr-cross-machine-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const modPath = "./work-group-device-check.ts";
async function loadModule(): Promise<object> {
  const mod: unknown = await import(modPath).catch((err: unknown) => {
    throw new Error(`#834 待实现：apps/server/src/service/work-group-device-check.ts 加载失败：${String(err)}`);
  });
  if (typeof mod !== "object" || mod === null) throw new Error(`${modPath} 没有导出模块对象`);
  return mod;
}
async function load(name: string): Promise<(...args: unknown[]) => Promise<unknown>> {
  const fn: unknown = Reflect.get(await loadModule(), name);
  if (typeof fn !== "function") throw new Error(`${name} 没有从 ${modPath} 导出`);
  return async (...args) => { const out: unknown = await Promise.resolve(Reflect.apply(fn, undefined, args)); return out; };
}
// ─────────────────────────────────────────

const TARGET = "devbox";
const LOCAL = "<m1-local-core>";
const ALL_IDS = ["hc_version", "leak_guard_shims", "gitleaks", "private_words", "gh_auth", "runtime", "keeps_running_after_logout"];
const SHIM_DEPENDENTS = ["leak_guard_shims", "gitleaks", "private_words"];
const SHIM_VERSION = "a1b2c3d-5ab15ab1";
const DIGEST = "5ab1".repeat(16);
const EXPECTED = { shimVersion: SHIM_VERSION, shimDigest: DIGEST, gitleaksVersion: "8.30.1" };
const BIN = "/home/dev/.local/bin";
const GIT_SHIM = `${BIN}/git`;
const GH_SHIM = `${BIN}/gh`;
const RELEASE = `/home/dev/.local/share/orca-board-shims/releases/${SHIM_VERSION}`;
const MANIFEST = `${RELEASE}/manifest.json`;
const PRIVATE = "/home/dev/.config/orca-board/gitleaks-private.toml";
const NATIVE = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x3e, 0x00]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "cmd"]);

interface FakeFile { readonly data: string | Buffer; readonly readable?: boolean }
interface Device {
  os: "Linux" | "Darwin"; hc: string | null; gitleaks: string | null; ghAuth: boolean; node: string | null; pnpm: string | null; linger: "yes" | "no";
  readonly path: Map<string, string>; readonly files: Map<string, FakeFile>;
}
interface DevicePatch extends Partial<Omit<Device, "path" | "files">> {
  readonly path?: Readonly<Record<string, string | null>>; readonly files?: Readonly<Record<string, FakeFile | null>>;
}

function launcher(entry: string, digestLine = `ORCA_BOARD_SHIM_DIGEST='${DIGEST}' \\`): string {
  return ["#!/bin/bash", `# 由 orca-board tools/install-shims.ts 生成（version: ${SHIM_VERSION}）`, `ORCA_BOARD_SHIM_VERSION='${SHIM_VERSION}' \\`, digestLine,
    "ORCA_BOARD_GITLEAKS_BIN='/opt/tools/gitleaks' \\", `ORCA_BOARD_PRIVATE_GITLEAKS='${PRIVATE}' \\`, `exec '/usr/bin/node' '${RELEASE}/${entry}' "$@"`, ""].join("\n");
}

function overlay<T>(base: Map<string, T>, patch: Readonly<Record<string, T | null>> = {}): Map<string, T> {
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) base.delete(key); else base.set(key, value);
  }
  return base;
}

function device(patch: DevicePatch = {}): Device {
  const path = new Map(Object.entries({ git: GIT_SHIM, gh: GH_SHIM, gitleaks: "/opt/tools/gitleaks", node: "/usr/bin/node", pnpm: `${BIN}/pnpm`, hc: `${BIN}/hc`, loginctl: "/usr/bin/loginctl" }));
  const files = new Map<string, FakeFile>([
    [GIT_SHIM, { data: launcher("check-git-push.mjs") }], [GH_SHIM, { data: launcher("check-outbound-github.mjs") }],
    [MANIFEST, { data: `${JSON.stringify({ version: SHIM_VERSION, sourceCommit: "a1b2c3d" }, null, 2)}\n` }],
    [PRIVATE, { data: '[[rules]]\nid = "owner-words"\n' }], ["/usr/bin/git", { data: NATIVE }], ["/usr/bin/gh", { data: NATIVE }],
  ]);
  const { path: pathPatch, files: filePatch, ...rest } = patch;
  const base = { os: "Linux", hc: "hc 0.1.23\n", gitleaks: "8.30.1\n", ghAuth: true, node: "v22.12.0\n", pnpm: "10.4.1\n", linger: "yes" } satisfies Partial<Device>;
  return { ...base, ...rest, path: overlay(path, pathPatch), files: overlay(files, filePatch) };
}

type Reply = { readonly code: number; readonly out?: string | Buffer; readonly err?: string } | Error;
type Handler = (args: readonly string[], d: Device) => Reply | null;
const ok = (out: string | Buffer): Reply => ({ code: 0, out });
const bad = (code: number, err = ""): Reply => ({ code, err });
const only = (args: readonly string[], flags: readonly string[]): boolean => args.length === 1 && flags.includes(args[0] ?? "");
const version = (value: string | null, bin: string, args: readonly string[], flags: readonly string[]): Reply | null =>
  !only(args, flags) ? null : value === null ? new Error(`spawn ${bin} ENOENT`) : ok(value);

function fileReply(d: Device, path: string | undefined): Reply {
  const file = path === undefined ? undefined : d.files.get(path);
  if (file === undefined) return bad(1, `${String(path)}: No such file or directory`);
  return file.readable === false ? bad(1, `${String(path)}: Permission denied`) : ok(file.data);
}
function testReply(args: readonly string[], d: Device): Reply {
  const [flag, path, ...extra] = args.filter((a) => a !== "]");
  const file = path === undefined ? undefined : d.files.get(path);
  const known = ["-r", "-f", "-e", "-s"].includes(flag ?? "") && extra.length === 0;
  return known && file !== undefined && (flag !== "-r" || file.readable !== false) ? ok("") : bad(1);
}
const whichReply = (d: Device, name: string | undefined): Reply => (name !== undefined && d.path.has(name) ? ok(`${d.path.get(name) ?? ""}\n`) : bad(1));
function lingerReply(args: readonly string[], d: Device): Reply | null {
  if (d.os === "Darwin") return new Error("spawn loginctl ENOENT");
  if (args[0] !== "show-user" || !args.some((a) => /(?:^|=)Linger$/u.test(a))) return null;
  return ok(args.includes("--value") || args.includes("-P") ? `${d.linger}\n` : `Linger=${d.linger}\n`);
}
function idReply(args: readonly string[]): Reply | null {
  if (args.join(" ") === "-un" || args.join(" ") === "-u -n") return ok("dev\n");
  return only(args, ["-u"]) ? ok("1000\n") : null;
}

const HANDLERS = new Map<string, Handler>([
  ["hc", (a, d) => (!only(a, ["--version", "-V"]) ? null : d.hc === null ? bad(1, "hc: cannot reach herdr-core") : ok(d.hc))],
  ["which", (a, d) => whichReply(d, a.find((x) => !x.startsWith("-")))],
  ["command", (a, d) => (a[0] === "-v" && a.length === 2 ? whichReply(d, a[1]) : null)],
  ["cat", (a, d) => fileReply(d, a.at(-1))], ["head", (a, d) => fileReply(d, a.at(-1))],
  ["test", testReply], ["[", testReply], ["loginctl", lingerReply], ["id", idReply], ["whoami", () => ok("dev\n")],
  ["uname", (a, d) => (a.length === 0 || only(a, ["-s"]) ? ok(`${d.os}\n`) : null)],
  ["gitleaks", (a, d) => version(d.gitleaks, "gitleaks", a, ["version", "--version"])],
  ["gh", (a, d) => (a.join(" ") !== "auth status" ? null : d.ghAuth ? ok("Logged in to github.com\n") : bad(1, "You are not logged into any GitHub hosts."))],
  ["node", (a, d) => version(d.node, "node", a, ["--version", "-v"])], ["pnpm", (a, d) => version(d.pnpm, "pnpm", a, ["--version", "-v"])],
]);

function respond(d: Device, argv: readonly string[], violations: string[]): Reply {
  const bin = basename(argv[0] ?? "");
  const reply = SHELLS.has(bin) ? null : (HANDLERS.get(bin)?.(argv.slice(1), d) ?? null);
  if (reply !== null) return reply;
  violations.push(`${SHELLS.has(bin) ? "shell" : "unsupported"}: ${argv.join(" ")}`);
  return bad(127, "fake device: unsupported command");
}

interface Fake { readonly client: Pick<HerdrClientPort, "execOnMachine" | "readFile">; readonly calls: RemoteExecParams[]; readonly violations: string[] }

function fakeClient(devices: ReadonlyMap<string, Device>): Fake {
  const calls: RemoteExecParams[] = [];
  const violations: string[] = [];
  const execOnMachine = (p: RemoteExecParams): Promise<HerdrExecResult> => {
    calls.push(p);
    try {
      assertRemoteExecCommandAllowed(p.argv);
    } catch (err: unknown) {
      violations.push(`denied: ${p.argv.join(" ")}`);
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const d = devices.get(p.onLocalCore === true ? LOCAL : p.machineName);
    const r = d === undefined ? new Error(`machine_unknown: ${p.machineName}`) : respond(d, p.argv, violations);
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(fakeHcExecResult({ code: r.code, stdout: r.out ?? "", stderr: r.err ?? "" }));
  };
  const readFile = (p: HerdrFileReadParams): Promise<HerdrFileReadResult> => {
    const file = devices.get(p.on ?? LOCAL)?.files.get(p.path);
    if (file === undefined || file.readable === false) return Promise.reject(new Error(`file.read failed: ${p.path}`));
    const text = typeof file.data === "string" ? file.data : file.data.toString("utf8");
    const lines = text.split("\n").length;
    return Promise.resolve({ text, first: 1, last: lines, lines });
  };
  return { client: { execOnMachine, readFile }, calls, violations };
}

const fleet = (target: Device, local: Device = device(), more: Readonly<Record<string, Device>> = {}): Map<string, Device> =>
  new Map([[LOCAL, local], [TARGET, target], ...Object.entries(more)]);

interface Item { readonly id: string; readonly status: string; readonly text: string }
interface Outcome { readonly ok: boolean; readonly items: readonly Item[]; readonly failed: readonly string[]; readonly failText: string; readonly violations: readonly string[] }

const get = (v: unknown, k: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : typeof v === "object" && v !== null ? Object.values(v).flatMap((x: unknown) => strings(x)) : []);

function outcome(raw: unknown, fake: Fake): Outcome {
  const checks = get(raw, "checks");
  const list: readonly unknown[] = Array.isArray(checks) ? checks : [];
  const items = list.map((c) => ({ id: str(get(c, "id")), status: str(get(c, "status")), text: strings(c).join("\n") }));
  const failedItems = items.filter((i) => i.status === "fail");
  const failText = [str(get(raw, "message")), ...failedItems.map((i) => i.text)].join("\n");
  return { ok: get(raw, "ok") === true, items, failed: [...new Set(failedItems.map((i) => i.id))], failText, violations: [...fake.violations] };
}

async function preflight(target: Device, local: Device = device(), extra: Readonly<Record<string, unknown>> = {}): Promise<Outcome & { readonly calls: readonly RemoteExecParams[] }> {
  const fake = fakeClient(fleet(target, local));
  const run = await load("checkTargetDevicePreflight");
  const raw = await run({ client: fake.client, expected: EXPECTED, ...extra }, { machine: TARGET, ...extra });
  return { ...outcome(raw, fake), calls: fake.calls };
}

type Check = (machine: string, extra?: Readonly<Record<string, unknown>>) => Promise<Outcome>;
async function makeChecker(fake: Fake, now: () => number, extra: Readonly<Record<string, unknown>> = {}): Promise<Check> {
  const create = await load("createWorkGroupDeviceChecker");
  const checker = await create({ client: fake.client, expected: EXPECTED, now, ttlMs: 60_000, ...extra });
  const check = get(checker, "check");
  if (typeof check !== "function") throw new Error("createWorkGroupDeviceChecker 的返回值缺 check(input)");
  return async (machine, more = {}) => outcome(await Promise.resolve<unknown>(Reflect.apply(check, checker, [{ machine, ...more }])), fake);
}

/** 放行时应为空：列出不认得的命令、ok 不为 true、未通过或缺失的检查项。 */
function passProblems(o: Outcome): string[] {
  return [
    ...o.violations.map((v) => `假设备不认得 / 白名单不放行 / 走了 shell：${v}`),
    ...(o.ok ? [] : [`ok 不是 true：${o.failText}`]),
    ...o.items.filter((i) => i.status !== "pass" && i.status !== "not_applicable").map((i) => `检查项 ${i.id} 为 ${i.status}：${i.text}`),
    ...ALL_IDS.filter((id) => !o.items.some((i) => i.id === id)).map((id) => `缺检查项 ${id}`),
  ];
}

/** 拒派时应为空：ok 须为 false、失败项须含 id 且不超出 allowed、失败说明须匹配 hint（原因 / 修法）。 */
function refusalProblems(o: Outcome, id: string, allowed: readonly string[] = [id], hint = /\S/u): string[] {
  const ctx = `（失败说明：${o.failText.replace(/\s+/gu, " ")}；违规命令：${o.violations.join(" | ")}）`;
  return [
    ...(o.ok ? [`应拒派却 ok: true${ctx}`] : []),
    ...(o.failed.includes(id) ? [] : [`失败项里没有 ${id}${ctx}`]),
    ...o.failed.filter((f) => !allowed.includes(f)).map((f) => `不该失败的检查项 ${f}${ctx}`),
    ...(hint.test(o.failText) ? [] : [`失败说明缺少 ${String(hint)}${ctx}`]),
  ];
}

const hcCalls = (calls: readonly RemoteExecParams[]): readonly RemoteExecParams[] => calls.filter((c) => basename(c.argv[0] ?? "") === "hc");
const statusOf = (o: Outcome, id: string): readonly string[] => o.items.filter((i) => i.id === id).map((i) => i.status);

describe("第 2 条：herdr-core 版本下限 >= 0.1.23（主控机与目标设备都核）", () => {
  it.each(["hc 0.1.23\n", "herdr-core 0.1.24\n", "hc 0.1.100\n", "hc 0.2.0\n", "1.0.0\n"])("目标设备 %j 放行，两端各跑一次只读 hc 版本探针", async (hc) => {
    const o = await preflight(device({ hc }));
    expect(passProblems(o)).toEqual([]);
    expect(hcCalls(o.calls).some((c) => c.onLocalCore === true)).toBe(true);
    expect(hcCalls(o.calls).some((c) => c.onLocalCore !== true && c.machineName === TARGET)).toBe(true);
    expect(hcCalls(o.calls).filter((c) => c.argv.length !== 2 || !["--version", "-V"].includes(c.argv[1] ?? ""))).toEqual([]);
  });

  it.each(["hc 0.1.22\n", "hc 0.1.9\n", "hc 0.0.99\n", "hc version unknown\n", null])("目标设备 hc 输出 %j → 拒派并提示 hc machine update devbox", async (hc) => {
    expect(refusalProblems(await preflight(device({ hc })), "hc_version", ["hc_version"], /hc machine update devbox/u)).toEqual([]);
  });

  it.each(["hc 0.1.22\n", "hc 0.1.9\n", null])("主控机 hc 输出 %j → 拒派并提示 hc machine update", async (hc) => {
    expect(refusalProblems(await preflight(device(), device({ hc })), "hc_version", ["hc_version"], /hc machine update/u)).toEqual([]);
  });

  it("目标设备连不上（exec 全部失败）→ ok: false，不抛错", async () => {
    const fake = fakeClient(new Map([[LOCAL, device()]]));
    const run = await load("checkTargetDevicePreflight");
    const o = outcome(await run({ client: fake.client, expected: EXPECTED }, { machine: TARGET }), fake);
    expect({ ok: o.ok, anyFailed: o.failed.length > 0 }).toEqual({ ok: false, anyFailed: true });
  });
});

const SHIM_BREAKS: readonly { readonly name: string; readonly target: Device }[] = [
  { name: "PATH 里的 git 是原生二进制（替身装了但没排在前面）", target: device({ path: { git: "/usr/bin/git" } }) },
  { name: "PATH 里的 gh 是原生二进制", target: device({ path: { gh: "/usr/bin/gh" } }) },
  { name: "PATH 里找不到 git", target: device({ path: { git: null } }) },
  { name: "gh 启动脚本的 ORCA_BOARD_SHIM_DIGEST 不是 64 位十六进制", target: device({ files: { [GH_SHIM]: { data: launcher("check-outbound-github.mjs", "ORCA_BOARD_SHIM_DIGEST='not-a-digest' \\") } } }) },
  { name: "git 启动脚本的摘要与主控机不一致", target: device({ files: { [GIT_SHIM]: { data: launcher("check-git-push.mjs", `ORCA_BOARD_SHIM_DIGEST='${"0ff1".repeat(16)}' \\`) } } }) },
  { name: "gh 启动脚本缺 ORCA_BOARD_SHIM_DIGEST 行", target: device({ files: { [GH_SHIM]: { data: launcher("check-outbound-github.mjs", "# digest line removed") } } }) },
  { name: "快照 manifest.json 不存在", target: device({ files: { [MANIFEST]: null } }) },
  { name: "快照 manifest.json 不可读", target: device({ files: { [MANIFEST]: { data: `{"version":"${SHIM_VERSION}"}`, readable: false } } }) },
  { name: "manifest.json 的 version 与主控机不一致", target: device({ files: { [MANIFEST]: { data: JSON.stringify({ version: "0000000-deadbeef", sourceCommit: "0000000" }) } } }) },
  { name: "manifest.json 不是合法 JSON", target: device({ files: { [MANIFEST]: { data: "{ version: broken" } } }) },
];

describe("第 3 条：防泄露替身（git / gh）存在性、版本与完整性摘要", () => {
  it.each(SHIM_BREAKS)("$name → 拒派并提示重装替身", async ({ target }) => {
    expect(refusalProblems(await preflight(target), "leak_guard_shims", SHIM_DEPENDENTS, /install-shims|重新安装|重装/u)).toEqual([]);
  });
});

describe("第 4 条：gitleaks 钉定版本与私人词配置", () => {
  it.each(["8.30.1\n", "v8.30.1\n"])("gitleaks 输出 %j 与钉定 8.30.1 一致 → 放行", async (gitleaks) => {
    expect(passProblems(await preflight(device({ gitleaks })))).toEqual([]);
  });

  it.each(["8.30.0\n", "v8.31.1\n", "9.30.1\n", "8.30.10\n", "8.3.1\n", null])("gitleaks 输出 %j → 拒派", async (gitleaks) => {
    expect(refusalProblems(await preflight(device({ gitleaks })), "gitleaks")).toEqual([]);
  });

  it.each([{ name: "不存在", file: null }, { name: "存在但不可读", file: { data: "[[rules]]\n", readable: false } }])("私人词配置$name → 拒派", async ({ file }) => {
    expect(refusalProblems(await preflight(device({ files: { [PRIVATE]: file } })), "private_words")).toEqual([]);
  });
});

describe("第 5 条：运行环境与 linger", () => {
  it.each([
    { name: "Linux 上 Linger=yes", os: "Linux", status: "pass" },
    { name: "macOS", os: "Darwin", status: "not_applicable" },
  ] satisfies readonly { name: string; os: Device["os"]; status: string }[])("$name → keeps_running_after_logout 为 $status，整体 ok: true", async ({ os, status }) => {
    const o = await preflight(device({ os, linger: "yes" }));
    expect(passProblems(o)).toEqual([]);
    expect(statusOf(o, "keeps_running_after_logout")).toEqual([status]);
  });

  it.each([
    { name: "gh 未登录", target: device({ ghAuth: false }), id: "gh_auth", hint: /gh auth login/u },
    { name: "缺 node", target: device({ node: null }), id: "runtime", hint: /node/u },
    { name: "缺 pnpm", target: device({ pnpm: null }), id: "runtime", hint: /pnpm/u },
    { name: "Linux 未开 linger（Linger=no）", target: device({ linger: "no" }), id: "keeps_running_after_logout", hint: /enable-linger/u },
  ])("$name → 拒派并写明原因与修法", async ({ target, id, hint }) => {
    expect(refusalProblems(await preflight(target), id, [id], hint)).toEqual([]);
  });
});

describe("第 5 条：短时缓存只收全过结果（注入时钟）", () => {
  it("全过结果在 TTL 内复用、过期后重查", async () => {
    const clock = { t: 1_000 };
    const fake = fakeClient(fleet(device()));
    const check = await makeChecker(fake, () => clock.t);
    expect(passProblems(await check(TARGET))).toEqual([]);
    const first = fake.calls.length;
    clock.t += 59_999;
    expect((await check(TARGET)).ok).toBe(true);
    expect({ first: first > 0, cachedCalls: fake.calls.length }).toEqual({ first: true, cachedCalls: first });
    clock.t += 2;
    expect((await check(TARGET)).ok).toBe(true);
    expect(fake.calls.length).toBeGreaterThan(first);
  });

  it.each([
    { name: "Linux 未开 linger", breakIt: { linger: "no" }, fixIt: { linger: "yes" } },
    { name: "gitleaks 版本偏差", breakIt: { gitleaks: "8.29.0\n" }, fixIt: { gitleaks: "8.30.1\n" } },
    { name: "目标设备 hc 过旧", breakIt: { hc: "hc 0.1.20\n" }, fixIt: { hc: "hc 0.1.23\n" } },
  ] satisfies readonly { name: string; breakIt: Partial<Device>; fixIt: Partial<Device> }[])("失败绝不缓存（$name）：每次都重查，修好后立刻放行", async ({ breakIt, fixIt }) => {
    const target = Object.assign(device(), breakIt);
    const fake = fakeClient(fleet(target));
    const check = await makeChecker(fake, () => 5_000);
    expect((await check(TARGET)).ok).toBe(false);
    const afterFirst = fake.calls.length;
    expect((await check(TARGET)).ok).toBe(false);
    expect(fake.calls.length).toBeGreaterThan(afterFirst);
    Object.assign(target, fixIt);
    expect(passProblems(await check(TARGET))).toEqual([]);
  });

  it("缓存按设备分开：一台全过不让另一台免检", async () => {
    const check = await makeChecker(fakeClient(fleet(device(), device(), { "lab-box": device({ gitleaks: "8.31.0\n" }) })), () => 9_000);
    expect(passProblems(await check(TARGET))).toEqual([]);
    expect(refusalProblems(await check("lab-box"), "gitleaks")).toEqual([]);
  });
});

describe("不提供跳过 / 绕过安全检查的开关", () => {
  const BYPASS = { skip: [...ALL_IDS], skipChecks: [...ALL_IDS], skipSecurityChecks: true, skipPreflight: true, bypass: true, force: true, allowUnsafe: true, insecure: true, noVerify: true };

  it("一次性预检与带缓存核对都无视这些字段，照样拒派", async () => {
    expect(refusalProblems(await preflight(device({ gitleaks: "8.29.0\n" }), device(), BYPASS), "gitleaks")).toEqual([]);
    const check = await makeChecker(fakeClient(fleet(device({ gitleaks: "8.29.0\n" }))), () => 1, BYPASS);
    expect(refusalProblems(await check(TARGET, BYPASS), "gitleaks")).toEqual([]);
  });

  it("模块不导出任何跳过 / 绕过入口", async () => {
    const names = Object.keys(await loadModule());
    expect(names).toEqual(expect.arrayContaining(["checkTargetDevicePreflight", "createWorkGroupDeviceChecker"]));
    expect(names.filter((n) => /skip|bypass|force|unsafe|insecure/iu.test(n))).toEqual([]);
  });
});
