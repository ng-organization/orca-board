import type { HerdrClientPort, HerdrExecResult } from "../adapters/herdr-types.ts";
import { buildExecParams } from "./work-group-worktree-helpers.ts";

const DEVICE_TIMEOUT_SECONDS = 15;
/** 产品给角色建的目录只有这两种名字：工作组角色 `mktemp -d /tmp/orca-role.XXXXXXXXXX`，旁活 `/tmp/orca-side-side-<12 位十六进制>`。 */
const ROLE_DIR_PATTERN = /^\/tmp\/(?:orca-role\.[A-Za-z0-9]{10}|orca-side-side-[0-9a-f]{12})(?=\/|$)/u;

const EXIT_MISSING = 10;
const EXIT_NOT_ROLE_DIR = 11;

/**
 * 在设备上一次做完「核对、换掉」，中间不留给目录被收走的空当。
 *
 * - 目录、`orca` 不在就停：临时文件建在目录里，目录没了只会失败，不会补建出目录。
 * - 目录和文件是别人的、是软链接、或不是产品写的那份 `orca`，不写。
 * - 已经是这一版、也能执行就不写；要写先写临时文件（`cp -p` 带上原来的权限）再改名，任何时候看到的都是完整的一份。
 * - 执行权限丢了的补成产品建它时的 0700。
 * - 上次断在半路留下的临时文件，过了一分钟才清：刚建的可能是另一份脚本正在写的。
 */
const REPLACE_SCRIPT = [
  "export LC_ALL=C",
  'dir=$1; new=$2; file="$dir/orca"',
  `[ -d "$dir" ] && [ -e "$file" ] || exit ${String(EXIT_MISSING)}`,
  `[ ! -L "$dir" ] && [ -O "$dir" ] && [ -f "$file" ] && [ ! -L "$file" ] && [ -f "$dir/role-settings.json" ] || exit ${String(EXIT_NOT_ROLE_DIR)}`,
  `grep -q "^const CONTRACT_VERSION = " "$file" || exit ${String(EXIT_NOT_ROLE_DIR)}`,
  'find "$dir" -maxdepth 1 -name ".orca-next.*" -mmin +1 -exec rm -f {} +',
  'printf %s "$new" | cmp -s - "$file" && [ -x "$file" ] && exit 0',
  'if next=$(mktemp "$dir/.orca-next.XXXXXXXX"); then',
  "  trap 'rm -f \"$next\"' EXIT",
  "  trap 'exit 1' HUP INT TERM",
  '  cp -p "$file" "$next" && printf %s "$new" > "$next" && { [ -x "$next" ] || chmod 0700 "$next"; } && mv -f "$next" "$file" && exit 0',
  "fi",
  `[ -d "$dir" ] || exit ${String(EXIT_MISSING)}`,
  "exit 1",
].join("\n");

/** 从正在跑的进程的环境变量里只取角色目录这一项，别的变量不出设备。Linux 读 /proc，macOS 用 ps。 */
const FIND_DIR_SCRIPT = [
  'if [ -r "/proc/$1/environ" ]; then tr "\\0" "\\n" < "/proc/$1/environ"; else ps -E -ww -o command= -p "$1" | tr " " "\\n"; fi |',
  "  sed -n 's|^ORCA_TOKEN_FILE=\\(.*\\)/role-credential.json$|\\1|p' | head -n 1",
].join("\n");

export type ReplaceOutcome = "current" | "missing" | "not_role_dir" | "denied" | "disk_full" | "write_failed";

class DeviceNoAnswerError extends Error {
  constructor() {
    super("device did not answer in time");
    this.name = "DeviceNoAnswerError";
  }
}

type ExecPort = Pick<HerdrClientPort, "execOnMachine">;

/** 路径在产品建的角色目录里时，返回那个目录。 */
function roleDirOfPath(path: string): string | null {
  return ROLE_DIR_PATTERN.exec(path)?.[0] ?? null;
}

/** 启动参数里指着的角色目录；没有、或指着不止一个时为 null。 */
export function roleDirFromArgv(argv: readonly string[]): string | null {
  const dirs = new Set(argv.map(roleDirOfPath).filter((dir) => dir !== null));
  const [only] = dirs;
  return dirs.size === 1 && only !== undefined ? only : null;
}

/** 到设备上跑一段脚本。连不上、超时、没有退出码都算没应答，一律抛错，由调用方留着以后再试。 */
async function runScript(client: ExecPort, machine: string, script: string, args: readonly string[]): Promise<{ readonly code: number; readonly res: HerdrExecResult }> {
  const res = await client.execOnMachine(buildExecParams(machine, ["sh", "-c", script, "sh", ...args], DEVICE_TIMEOUT_SECONDS));
  if (res.timed_out || typeof res.code !== "number") throw new DeviceNoAnswerError();
  return { code: res.code, res };
}

export async function roleDirFromProcess(client: ExecPort, machine: string, pid: number): Promise<string | null> {
  const { res } = await runScript(client, machine, FIND_DIR_SCRIPT, [String(pid)]);
  return roleDirFromArgv([res.stdout.toString("utf8").trim()]);
}

/** 原文带着路径，只归类、不外传。 */
function classifyWriteFailure(stderr: string): ReplaceOutcome {
  if (/permission denied|not permitted|read-only/iu.test(stderr)) return "denied";
  return /no space|quota/iu.test(stderr) ? "disk_full" : "write_failed";
}

export async function replaceRoleCli(client: ExecPort, machine: string, dir: string, script: string): Promise<ReplaceOutcome> {
  if (roleDirOfPath(dir) !== dir) return "not_role_dir";
  const { code, res } = await runScript(client, machine, REPLACE_SCRIPT, [dir, script]);
  if (code === 0) return "current";
  if (code === EXIT_MISSING) return "missing";
  return code === EXIT_NOT_ROLE_DIR ? "not_role_dir" : classifyWriteFailure(res.stderr.toString("utf8"));
}
