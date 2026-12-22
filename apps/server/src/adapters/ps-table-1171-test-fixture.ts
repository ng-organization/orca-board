// #1171 验收测试夹具：假的命令执行（喂给 listPosixSubtreeProcesses 的 runCommand）。
// - `ps` 照下面的进程表、按真 ps 的样子回：认 -o 列（含 -eo / -axo / -Ao 合写与多个 -o）、-p 过滤（逗号或空格分隔），
//   不给 -p 就列全表；没有匹配的进程时退出码 1；列名不带「=」时第一行是表头。
// - `pgrep` 按用例回失败：退出码 1 空输出、退出码 3 报错、起不来（ENOENT）。其他命令一律当找不到。
import type { BoundedCommandResult, RunBoundedCommandOptions } from "./bounded-command.ts";

export interface FakeProc {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly args: string;
}

/** 终端根（zsh）→ agy-swap 包装进程 → agy → agy 起的语言服务。 */
export const TREE = { root: 4100, wrapper: 4200, agy: 4300, helper: 4400 } as const;
export const TREE_PIDS: readonly number[] = [TREE.root, TREE.wrapper, TREE.agy, TREE.helper];

/** 进程表：上面那棵树，另有无关进程（含另一棵挂在别处的 agy 树）。 */
const PROC_TABLE: readonly FakeProc[] = [
  { pid: 1, ppid: 0, comm: "/sbin/launchd", args: "/sbin/launchd" },
  { pid: 900, ppid: 1, comm: "/usr/libexec/other", args: "/usr/libexec/other --daemon" },
  { pid: TREE.root, ppid: 1, comm: "-zsh", args: "-zsh" },
  { pid: TREE.wrapper, ppid: TREE.root, comm: "node", args: "node /opt/agy-swap/bin/agy-swap run 7 --no-failover -- --model claude-opus-5-5-high" },
  { pid: TREE.agy, ppid: TREE.wrapper, comm: "agy", args: "agy --model claude-opus-5-5-high --mode auto" },
  { pid: TREE.helper, ppid: TREE.agy, comm: "language_server_macos_arm", args: "language_server_macos_arm --stdio" },
  { pid: 5100, ppid: 900, comm: "agy", args: "agy --model gemini-4-neon-high" },
  { pid: 5200, ppid: 5100, comm: "node", args: "node helper.js" },
];

const succeeded = (stdout: string): BoundedCommandResult => ({ ok: true, exitCode: 0, stdout, stderr: "" });
const failed = (code: number, stderr = ""): BoundedCommandResult => ({ ok: false, kind: "non_zero_exit", exitCode: code, signal: null, stdout: "", stderr });

function column(proc: FakeProc, name: string): string {
  switch (name) {
    case "pid": case "pgid": return String(proc.pid);
    case "ppid": return String(proc.ppid);
    case "stat": case "state": case "s": return "S";
    case "comm": case "ucomm": case "ucmd": return proc.comm;
    case "command": case "args": case "cmd": return proc.args;
    case "uid": return "501";
    case "user": return "owner";
    default: return "0";
  }
}

interface PsColumn { readonly name: string; readonly header: string }

function toColumns(specs: readonly string[]): readonly PsColumn[] {
  const cols = specs.flatMap((spec) => spec.split(",")).filter((part) => part.length > 0).map((part): PsColumn => {
    const eq = part.indexOf("=");
    return eq >= 0 ? { name: part.slice(0, eq).toLowerCase(), header: part.slice(eq + 1) } : { name: part.toLowerCase(), header: part.toUpperCase() };
  });
  return cols.length > 0 ? cols : [{ name: "pid", header: "PID" }, { name: "comm", header: "COMM" }];
}

function parsePsArgv(argv: readonly string[]): { readonly cols: readonly PsColumn[]; readonly pids: ReadonlySet<number> | null } {
  const specs: string[] = [];
  let pids: Set<number> | null = null;
  let i = 1;
  while (i < argv.length) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1] ?? "";
    const takesValue = /^-[A-Za-z]*o$/u.test(arg) || arg === "--format" || arg === "-p" || arg === "--pid";
    if (arg === "-p" || arg === "--pid") pids = new Set(next.split(/[,\s]+/u).filter((s) => s.length > 0).map(Number));
    else if (takesValue) specs.push(next);
    else if (arg.startsWith("-o") && arg.length > 2) specs.push(arg.slice(2));
    i += takesValue ? 2 : 1;
  }
  return { cols: toColumns(specs), pids };
}

function fakePs(argv: readonly string[], table: readonly FakeProc[]): BoundedCommandResult {
  const { cols, pids } = parsePsArgv(argv);
  const rows = table.filter((p) => pids === null || pids.has(p.pid));
  if (rows.length === 0) return failed(1);
  const lines = rows.map((p) => cols.map((c) => column(p, c.name)).join(" "));
  const header = cols.some((c) => c.header.length > 0) ? [cols.map((c) => c.header).join(" ")] : [];
  return succeeded(`${[...header, ...lines].join("\n")}\n`);
}

export type PgrepMode = "exit1" | "exit3" | "spawn_error";

function pgrepFailure(mode: PgrepMode): BoundedCommandResult {
  if (mode === "exit1") return failed(1);
  if (mode === "exit3") return failed(3, "pgrep: Cannot get process list: sysmond service not found");
  const error = Object.assign(new Error("spawn pgrep ENOENT"), { code: "ENOENT" });
  return { ok: false, kind: "spawn_error", exitCode: null, signal: null, stdout: "", stderr: "", error };
}

export interface FakeRunner {
  readonly runCommand: (options: RunBoundedCommandOptions) => Promise<BoundedCommandResult>;
  /** 调过的命令（空格拼起来），出错时打印出来看。 */
  readonly calls: readonly string[];
}

export function fakeRunner(mode: PgrepMode, table: readonly FakeProc[] = PROC_TABLE): FakeRunner {
  const calls: string[] = [];
  const runCommand = (options: RunBoundedCommandOptions): Promise<BoundedCommandResult> => {
    const bin = options.argv[0] ?? "";
    calls.push(options.argv.join(" "));
    const name = bin.slice(bin.lastIndexOf("/") + 1);
    if (name === "ps") return Promise.resolve(fakePs(options.argv, table));
    return Promise.resolve(pgrepFailure(name === "pgrep" ? mode : "spawn_error"));
  };
  return { runCommand, calls };
}
