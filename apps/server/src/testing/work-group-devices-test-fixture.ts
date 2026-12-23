// 工作组测试共用夹具：主控机 m1 与远端 box2 上 machine.exec 的应答（argv 照真机命令认，不绑后台内部函数名）。
//
// 认得的命令：
// - 派活前预检（WorkGroupDeviceChecker）：两台设备装的是同一套防泄露替身。主控机「当前期望」的替身摘要与快照
//   manifest 版本，由后台在主控机本机 herdr-core（onLocalCore）上跑同样的 which / cat 读出；gitleaks 钉定版本取
//   tools/install-gitleaks.sh 里的 VERSION。测试要让预检不过时，只改远端一项（hc 版本过旧或 gh 未登录）。
// - 模型核对（TargetModelChecker）：测试把 AI 程序 agy 的 model_check_command 设为 ["agy", "models", "--plain"]，
//   每行一个模型编号；「装了几家厂商」按目标设备上列出来的模型所属厂商算（单厂商场景同时把角色表里的模型都改成同一家）。
// - worktree：git -C <仓库> remote get-url origin 回 ORIGIN_URL；git worktree add / remove 改动内存文件系统；
//   标成脏的 worktree 在 git status --porcelain 里有改动，不带 --force 的 git worktree remove 会失败。
// - 目标设备原有 PATH（printenv PATH，或 sh -c 里的 $PATH）为 DEVICE_PATH。
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { DEVICE_HOME, FakeFs, splitShellScript, type ExecHandler, type ExecOut } from "./work-group-device-fs-test-fixture.ts";

export const DEVICE_PATH = "/usr/local/bin:/usr/bin:/bin";
export const ORIGIN_URL = "https://example.com/org/repo.git";
const MULTI_VENDOR_MODELS: readonly string[] = ["gemini-helium-high", "gemini-helium-low", "gemini-4-neon-high", "claude-sonnet-5-5-high", "claude-opus-5-5"];
export const SINGLE_VENDOR_MODELS: readonly string[] = ["gemini-helium-high", "gemini-helium-low", "gemini-4-neon-high"];

const SHIM_BIN_DIR = "/opt/orca-shims/bin";
const SHIM_SNAPSHOT_DIR = "/opt/orca-shims/current";
const PRIVATE_WORDS = "/opt/orca-shims/private-gitleaks.toml";
const SHIM_DIGEST = "c0ffee".padEnd(64, "5");
const INSTALL_GITLEAKS = resolve(import.meta.dirname, "../../../../tools/install-gitleaks.sh");
const PINNED_GITLEAKS = readFileSync(INSTALL_GITLEAKS, "utf8").match(/^VERSION=(\S+)$/mu)?.[1] ?? "unpinned";

function shimText(bin: string): string {
  return [
    "#!/bin/sh",
    `ORCA_BOARD_SHIM_DIGEST='${SHIM_DIGEST}'`,
    `ORCA_BOARD_GITLEAKS_BIN='${SHIM_BIN_DIR}/gitleaks'`,
    `ORCA_BOARD_PRIVATE_GITLEAKS='${PRIVATE_WORDS}'`,
    `exec '/usr/bin/node' '${SHIM_SNAPSHOT_DIR}/${bin}.mjs' "$@"`,
    "",
  ].join("\n");
}

const STATIC_FILES: ReadonlyMap<string, string> = new Map([
  [`${SHIM_BIN_DIR}/git`, shimText("git")],
  [`${SHIM_BIN_DIR}/gh`, shimText("gh")],
  [`${SHIM_SNAPSHOT_DIR}/manifest.json`, `${JSON.stringify({ version: "shim-fake" })}\n`],
]);

export interface DeviceProfile {
  hcVersion: string;
  ghAuthed: boolean;
  models: readonly string[];
}

export interface ExecRecord {
  readonly machine: string;
  readonly argv: readonly string[];
}

export class FakeDevices {
  readonly fs = new FakeFs();
  readonly execs: ExecRecord[] = [];
  readonly dirtyWorktrees = new Set<string>();
  private readonly profiles = new Map<string, DeviceProfile>();
  private readonly handlers: ReadonlyMap<string, ExecHandler>;

  constructor() {
    this.handlers = new Map([...this.toolHandlers(), ...this.fs.handlers()]);
  }

  /** 某台设备的可改设定（hc 版本、gh 是否登录、agy 列出的模型）。 */
  profile(machine: string): DeviceProfile {
    const existing = this.profiles.get(machine);
    if (existing !== undefined) return existing;
    const created: DeviceProfile = { hcVersion: "hc 0.1.23", ghAuthed: true, models: MULTI_VENDOR_MODELS };
    this.profiles.set(machine, created);
    return created;
  }

  exec(params: RemoteExecParams): HerdrExecResult {
    const machine = params.onLocalCore === true ? LOCAL_MACHINE_CODE : params.machineName;
    this.execs.push({ machine, argv: [...params.argv] });
    return fakeHcExecResult(this.run(machine, params.argv));
  }

  /** 在 `machine` 上跑过、argv 里同时含 `parts` 每一项的命令。 */
  execsWith(machine: string, ...parts: readonly string[]): readonly ExecRecord[] {
    return this.execs.filter((rec) => rec.machine === machine && parts.every((p) => rec.argv.some((a) => a.includes(p))));
  }

  private run(machine: string, argv: readonly string[]): ExecOut {
    const [bin = "", ...args] = argv;
    if ((bin === "sh" || bin === "bash") && args[0] === "-c") return this.runScript(machine, args[1] ?? "");
    if (bin === "env") return this.run(machine, args.filter((a) => !a.includes("=")));
    return this.handlers.get(posix.basename(bin))?.({ machine, args }) ?? {};
  }

  private runScript(machine: string, script: string): ExecOut {
    let stdout = "";
    for (const command of splitShellScript(script, { PATH: DEVICE_PATH, HOME: DEVICE_HOME })) {
      const out = this.run(machine, command);
      stdout += out.stdout ?? "";
      if ((out.code ?? 0) !== 0) return { ...out, stdout };
    }
    return { stdout };
  }

  private toolHandlers(): readonly (readonly [string, ExecHandler])[] {
    return [
      ["hc", ({ machine, args }) => (args[0] === "--version" || args[0] === "-V" ? { stdout: `${this.profile(machine).hcVersion}\n` } : {})],
      ["which", ({ args }) => ({ stdout: `${args[0] === "git" || args[0] === "gh" ? SHIM_BIN_DIR : "/usr/bin"}/${args[0] ?? ""}\n` })],
      ["cat", ({ machine, args }) => this.cat(machine, args[0] ?? "")],
      ["gitleaks", () => ({ stdout: `${PINNED_GITLEAKS}\n` })],
      ["test", ({ machine, args }) => this.test(machine, args)],
      ["gh", ({ machine, args }) => this.gh(machine, args)],
      ["node", () => ({ stdout: "v22.12.0\n" })],
      ["pnpm", () => ({ stdout: "10.0.0\n" })],
      ["uname", () => ({ stdout: "Darwin\n" })],
      ["id", () => ({ stdout: "orca\n" })],
      ["printenv", ({ args }) => (args[0] === "PATH" ? { stdout: `${DEVICE_PATH}\n` } : {})],
      ["echo", ({ args }) => ({ stdout: `${args.join(" ")}\n` })],
      ["printf", ({ args }) => ({ stdout: args.length > 1 ? args.slice(1).join("") : (args[0] ?? "") })],
      ["agy", ({ machine, args }) => (args[0] === "models" ? { stdout: `${this.profile(machine).models.join("\n")}\n` } : {})],
      ["agy-swap", ({ machine, args }) => (args[0] === "run" && args.includes("models") ? { stdout: `${this.profile(machine).models.join("\n")}\n` } : {})],
      ["git", ({ machine, args }) => this.git(machine, args)],
    ];
  }

  private cat(machine: string, path: string): ExecOut {
    const fixed = STATIC_FILES.get(path);
    if (fixed !== undefined) return { stdout: fixed };
    const node = this.fs.get(machine, path);
    if (node?.kind === "file") return { stdout: node.data.toString("utf8") };
    return { code: 1, stderr: `cat: ${path}: No such file or directory\n` };
  }

  private test(machine: string, args: readonly string[]): ExecOut {
    const path = args[1] ?? args[0] ?? "";
    if (path === PRIVATE_WORDS) return {};
    return { code: this.fs.get(machine, path) !== undefined ? 0 : 1 };
  }

  private gh(machine: string, args: readonly string[]): ExecOut {
    if (args[0] !== "auth" || this.profile(machine).ghAuthed) return {};
    return { code: 1, stderr: "You are not logged into any GitHub hosts. Run gh auth login to authenticate.\n" };
  }

  private git(machine: string, args: readonly string[]): ExecOut {
    const scoped = args[0] === "-C";
    const dir = scoped ? (args[1] ?? "") : "";
    const sub = scoped ? args.slice(2) : args;
    const verb = sub[0] ?? "";
    if (verb === "remote") return { stdout: `${ORIGIN_URL}\n` };
    if (verb === "show-ref") return { code: 1 };
    if (verb === "status") return { stdout: this.dirtyWorktrees.has(dir) ? " M src/index.ts\n" : "" };
    if (verb === "worktree") return this.worktree(machine, sub.slice(1));
    if (verb === "clone") this.fs.mkdir(machine, sub[sub.length - 1] ?? "", 0o755);
    return {};
  }

  private worktree(machine: string, args: readonly string[]): ExecOut {
    const sep = args.indexOf("--");
    const target = sep >= 0 ? args[sep + 1] : args.filter((a) => !a.startsWith("-"))[1];
    if (target === undefined) return { code: 128, stderr: "fatal: missing worktree path\n" };
    if (args[0] === "add") this.fs.mkdir(machine, target, 0o755);
    if (args[0] !== "remove") return {};
    if (this.dirtyWorktrees.has(target) && !args.includes("--force")) {
      return { code: 128, stderr: `fatal: '${target}' contains modified or untracked files, use --force to delete it\n` };
    }
    this.fs.remove(machine, target);
    return {};
  }
}
