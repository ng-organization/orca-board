// 设备预检的两份单测共用：假设备照命令应答，主控机和目标设备各一台。命令直接执行、不经 shell。
// 客户端跟真的 HerdrClient 一样先过 assertRemoteExecCommandAllowed 白名单；不放行的、不认得的命令都记进 violations。
// 设备名、路径、摘要全是假的。
import { basename } from "node:path";
import { assertRemoteExecCommandAllowed } from "../adapters/herdr-actions.ts";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkTargetDevicePreflight, type DevicePreflightDeps, type DevicePreflightResult } from "./work-group-device-check.ts";

export const TARGET = "devbox";
const CONTROLLER = "<controller>";
const SHIM_VERSION = "a1b2c3d-5ab15ab1";
export const DIGEST = "5ab1".repeat(16);
export const EXPECTED: DevicePreflightDeps["expected"] = { shimVersion: SHIM_VERSION, shimDigest: DIGEST, gitleaksVersion: "8.30.1" };

const BIN = "/home/dev/.local/bin";
export const GIT_SHIM = `${BIN}/git`;
export const GH_SHIM = `${BIN}/gh`;
export const RELEASES = "/home/dev/.local/share/orca-board-shims/releases";
export const MANIFEST = `${RELEASES}/${SHIM_VERSION}/manifest.json`;
export const PRIVATE_WORDS = "/home/dev/.config/orca-board/gitleaks-private.toml";
const PINNED_GITLEAKS_BIN = "/opt/tools/gitleaks";
const NATIVE_BINARY = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x3e, 0x00]);

interface LauncherParts {
  /** 摘要那一整行；null 是没有这一行。 */
  readonly digestLine?: string | null;
  readonly gitleaksBin?: string | null;
  readonly privateWords?: string;
  readonly release?: string;
}

export const digestLine = (digest: string): string => `ORCA_BOARD_SHIM_DIGEST='${digest}' \\`;

/** 替身启动脚本的内容，照 tools/install-shims.ts 生成的样子。 */
export function launcher(entry: string, parts: LauncherParts = {}): string {
  const line = parts.digestLine === undefined ? digestLine(DIGEST) : parts.digestLine;
  const gitleaks = parts.gitleaksBin === undefined ? PINNED_GITLEAKS_BIN : parts.gitleaksBin;
  return [
    "#!/bin/bash", `ORCA_BOARD_SHIM_VERSION='${SHIM_VERSION}' \\`, ...(line === null ? [] : [line]),
    ...(gitleaks === null ? [] : [`ORCA_BOARD_GITLEAKS_BIN='${gitleaks}' \\`]),
    `ORCA_BOARD_PRIVATE_GITLEAKS='${parts.privateWords ?? PRIVATE_WORDS}' \\`,
    `exec '/usr/bin/node' '${RELEASES}/${parts.release ?? SHIM_VERSION}/${entry}' "$@"`, "",
  ].join("\n");
}
export const gitLauncher = (parts?: LauncherParts): FakeFile => ({ data: launcher("check-git-push.mjs", parts) });
export const ghLauncher = (parts?: LauncherParts): FakeFile => ({ data: launcher("check-outbound-github.mjs", parts) });

interface FakeFile { readonly data: string | Buffer; readonly readable?: boolean }

/** 各工具的输出；null 是没装（hc 是连不上本机 herdr-core）。 */
interface Facts {
  os: string; hc: string | null; gitleaks: string | null; ghAuth: boolean; node: string | null; pnpm: string | null; linger: "yes" | "no";
  /** 这些程序一跑就超时。 */
  hangs: readonly string[];
}
export interface Device extends Facts {
  readonly path: ReadonlyMap<string, string>;
  readonly files: ReadonlyMap<string, FakeFile>;
}
export interface DevicePatch extends Partial<Facts> {
  readonly path?: Readonly<Record<string, string | null>>;
  readonly files?: Readonly<Record<string, FakeFile | null>>;
}

function overlay<T>(base: Readonly<Record<string, T>>, patch: Readonly<Record<string, T | null>> = {}): Map<string, T> {
  const merged = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) merged.delete(key); else merged.set(key, value);
  }
  return merged;
}

/** 一台样样都过的设备，`patch` 改掉其中几样（值写 null 就是去掉）。 */
export function device(patch: DevicePatch = {}): Device {
  const { path, files, ...facts } = patch;
  return {
    os: "Linux", hc: "hc 0.1.23\n", gitleaks: "8.30.1\n", ghAuth: true, node: "v22.12.0\n", pnpm: "10.4.1\n", linger: "yes", hangs: [], ...facts,
    path: overlay({ git: GIT_SHIM, gh: GH_SHIM }, path),
    files: overlay<FakeFile>({
      [GIT_SHIM]: gitLauncher(), [GH_SHIM]: ghLauncher(), [MANIFEST]: { data: JSON.stringify({ version: SHIM_VERSION, sourceCommit: "a1b2c3d" }) },
      [PRIVATE_WORDS]: { data: '[[rules]]\nid = "owner-words"\n' }, "/usr/bin/git": { data: NATIVE_BINARY }, "/usr/bin/gh": { data: NATIVE_BINARY },
    }, files),
  };
}

type Reply = FakeHcExecOutput | Error;
const missing = (bin: string): Error => new Error(`spawn ${bin} ENOENT`);
const toolVersion = (bin: string, stdout: string | null): Reply => (stdout === null ? missing(bin) : { stdout });

function readableFile(d: Device, path: string): FakeFile | undefined {
  const file = d.files.get(path);
  return file?.readable === false ? undefined : file;
}

function catReply(d: Device, path: string): Reply {
  const file = readableFile(d, path);
  return file === undefined ? { code: 1, stderr: `${path}: cannot read` } : { stdout: file.data };
}

/** 带一个路径或程序名的命令，按最后一个参数应答。 */
const WITH_ARGUMENT: ReadonlyMap<string, (d: Device, argument: string) => Reply> = new Map<string, (d: Device, argument: string) => Reply>([
  ["which", (d, bin) => (d.path.has(bin) ? { stdout: `${d.path.get(bin) ?? ""}\n` } : { code: 1 })],
  ["cat", catReply],
  ["test -r", (d, path) => ({ code: readableFile(d, path) === undefined ? 1 : 0 })],
]);

/** 参数固定的命令，要整条一字不差。 */
const EXACT: ReadonlyMap<string, (d: Device) => Reply> = new Map<string, (d: Device) => Reply>([
  ["hc --version", (d) => (d.hc === null ? { code: 1, stderr: "hc: cannot reach herdr-core" } : { stdout: d.hc })],
  ["gitleaks version", (d) => toolVersion("gitleaks", d.gitleaks)],
  ["gh auth status", (d) => (d.ghAuth ? { stdout: "Logged in to github.com\n" } : { code: 1, stderr: "You are not logged into any GitHub hosts." })],
  ["node --version", (d) => toolVersion("node", d.node)],
  ["pnpm --version", (d) => toolVersion("pnpm", d.pnpm)],
  ["uname -s", (d) => ({ stdout: `${d.os}\n` })],
  ["id -un", () => ({ stdout: "dev\n" })],
  ["loginctl show-user dev -p Linger", (d) => (d.os === "Linux" ? { stdout: `Linger=${d.linger}\n` } : missing("loginctl"))],
]);

/** 不认得的命令回 null。 */
function reply(d: Device, argv: readonly string[]): Reply | null {
  const [bin = "", ...args] = argv;
  const withArgument = WITH_ARGUMENT.get(argv.slice(0, -1).join(" "));
  return withArgument?.(d, args.at(-1) ?? "") ?? EXACT.get([basename(bin), ...args].join(" "))?.(d) ?? null;
}

/** 用 class 写：真客户端也是 class，业务代码把方法拆下来调就会丢 this、当场报错。 */
export class FakeDeviceClient implements Pick<HerdrClientPort, "execOnMachine"> {
  readonly calls: RemoteExecParams[] = [];
  readonly violations: string[] = [];
  private readonly devices: ReadonlyMap<string, Device>;

  /** `targets` 是各台目标设备；不在里面的设备连不上。 */
  constructor(targets: Readonly<Record<string, Device>>, controller: Device = device()) {
    this.devices = new Map([[CONTROLLER, controller], ...Object.entries(targets)]);
  }

  execOnMachine(params: RemoteExecParams): Promise<HerdrExecResult> {
    this.calls.push(params);
    const command = params.argv.join(" ");
    try {
      assertRemoteExecCommandAllowed(params.argv);
    } catch (err: unknown) {
      this.violations.push(`denied: ${command}`);
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const target = this.devices.get(params.onLocalCore === true ? CONTROLLER : params.machineName);
    if (target === undefined) return Promise.reject(new Error(`machine_unknown: ${params.machineName}`));
    if (target.hangs.includes(basename(params.argv[0] ?? ""))) return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
    const out = reply(target, params.argv);
    if (out === null) this.violations.push(`unsupported: ${command}`);
    if (out instanceof Error) return Promise.reject(out);
    return Promise.resolve(fakeHcExecResult(out ?? { code: 127, stderr: "fake device: unsupported command" }));
  }
}

interface Preflight { readonly result: DevicePreflightResult; readonly client: FakeDeviceClient }

/** 对 TARGET 跑一次不带缓存的预检；`extra` 原样塞进依赖和输入，用来证明多塞字段没用。 */
export async function preflight(target: Device, controller: Device = device(), extra: Readonly<Record<string, unknown>> = {}): Promise<Preflight> {
  const client = new FakeDeviceClient({ [TARGET]: target }, controller);
  const result = await checkTargetDevicePreflight({ client, expected: EXPECTED, ...extra }, { machine: TARGET, ...extra });
  return { result, client };
}

/** 没过的检查项，按先后。 */
export function failedChecks(result: DevicePreflightResult): readonly string[] {
  return result.checks.filter((check) => check.status === "fail").map((check) => check.id);
}

/** 没过的检查项写的原因和修法，连同汇总说明。 */
export function refusalText(result: DevicePreflightResult): string {
  return [result.message ?? "", ...result.checks.filter((check) => check.status === "fail").flatMap((check) => [check.message, check.fix ?? ""])].join("\n");
}
