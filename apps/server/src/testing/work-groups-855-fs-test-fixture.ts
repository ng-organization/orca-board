// #855 验收测试夹具：假设备上的内存文件系统，以及它认得的几条建目录 / 定权限 / 清理命令。
//
// herdr-core 0.1.23 的 file.write 不带权限参数，所以权限只能另经 machine.exec 设定。这里认的写法：
// - mkdir [-p] [-m <模式> | --mode=<模式>] <路径>...；mktemp [-d] [-t] [-p <目录> | --tmpdir[=<目录>]] [<模板>]（目录 0700、文件 0600）；
// - chmod [-R] <八进制 | u+x 这类符号写法> <路径>...；rm [-rf] [--] <路径>...、rmdir <路径>...；
// - sh -c / bash -c '<用 &&、||、; 或换行连起来的上述命令>'（其中 $PATH、$HOME 按假设备的值展开）。
// file.write 新建的文件记 0644、顺手补出的目录记 0755（与真机默认 umask 022 一致）。
import { posix } from "node:path";

export interface ExecOut {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}

interface ExecCall {
  readonly machine: string;
  readonly args: readonly string[];
}

export type ExecHandler = (call: ExecCall) => ExecOut;

export interface FsNode {
  readonly kind: "file" | "dir";
  readonly mode: number;
  readonly data: Buffer;
}

export const DEVICE_HOME = "/home/orca";
const DEFAULT_TMP = "/tmp";
const PERM_BITS: Readonly<Record<string, number>> = { r: 4, w: 2, x: 1 };
const WHO_SHIFTS: Readonly<Record<string, number>> = { u: 6, g: 3, o: 0 };

export function absolutePath(path: string, cwd?: string): string {
  const joined = posix.isAbsolute(path) ? path : posix.join(cwd ?? DEVICE_HOME, path);
  const normalized = posix.normalize(joined);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function applyClause(mode: number, who: string, op: string, bits: number): number {
  let next = mode;
  for (const w of who) {
    const shift = WHO_SHIFTS[w] ?? 0;
    const value = bits << shift;
    if (op === "+") next |= value;
    else if (op === "-") next &= ~value;
    else next = (next & ~(7 << shift)) | value;
  }
  return next;
}

/** 八进制（600、0700）或符号写法（u+x、go=、a-w）；认不出时原样不变。 */
function parseMode(spec: string, current: number): number {
  if (/^[0-7]{3,4}$/u.test(spec)) return Number.parseInt(spec, 8) & 0o777;
  let mode = current;
  for (const clause of spec.split(",")) {
    const match = /^([ugoa]*)([+=-])([rwx]*)$/u.exec(clause);
    if (match === null) return current;
    const whoRaw = match[1] ?? "";
    const who = whoRaw === "" || whoRaw.includes("a") ? "ugo" : whoRaw;
    const bits = ((match[3] ?? "").match(/[rwx]/gu) ?? []).reduce((acc, ch) => acc | (PERM_BITS[ch] ?? 0), 0);
    mode = applyClause(mode, who, match[2] ?? "=", bits);
  }
  return mode;
}

/** 把 sh -c 的脚本拆成一条条命令（够用就行：不处理管道、子 shell 与引号里的分隔符）。 */
export function splitShellScript(script: string, vars: Readonly<Record<string, string>>): string[][] {
  const expanded = script.replace(/\$\{?([A-Z_]+)\}?/gu, (whole, name: string) => vars[name] ?? whole);
  return expanded
    .split(/\s*(?:&&|\|\||;|\n)\s*/u)
    .map((command) => [...command.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/gu)].map((m) => m[1] ?? m[2] ?? m[3] ?? ""))
    .filter((words) => words.length > 0);
}

function nodeKey(machine: string, path: string): string {
  return `${machine}\u0000${path}`;
}

function operands(args: readonly string[]): string[] {
  const sep = args.indexOf("--");
  if (sep >= 0) return [...args.slice(0, sep).filter((a) => !a.startsWith("-")), ...args.slice(sep + 1)];
  return args.filter((a) => !a.startsWith("-"));
}

export class FakeFs {
  private readonly nodes = new Map<string, FsNode>();
  private tempCount = 0;

  get(machine: string, path: string): FsNode | undefined {
    return this.nodes.get(nodeKey(machine, absolutePath(path)));
  }

  /** `dir` 自身及其下面还在的全部路径。 */
  under(machine: string, dir: string): string[] {
    const root = absolutePath(dir);
    const prefix = nodeKey(machine, root === "/" ? "/" : `${root}/`);
    return [...this.nodes.keys()]
      .filter((k) => k === nodeKey(machine, root) || k.startsWith(prefix))
      .map((k) => k.slice(machine.length + 1));
  }

  mkdir(machine: string, path: string, mode: number): void {
    const abs = absolutePath(path);
    const parent = posix.dirname(abs);
    if (parent !== abs && this.get(machine, parent) === undefined) this.mkdir(machine, parent, 0o755);
    if (this.get(machine, abs) === undefined) this.nodes.set(nodeKey(machine, abs), { kind: "dir", mode, data: Buffer.alloc(0) });
  }

  /** file.write：缺的目录按 0755 补出；返回写入那一刻所在目录原有的权限（目录原本不存在为 null）。 */
  write(machine: string, path: string, data: Buffer, cwd?: string): { readonly path: string; readonly parentMode: number | null } {
    const abs = absolutePath(path, cwd);
    const parentMode = this.get(machine, posix.dirname(abs))?.mode ?? null;
    this.mkdir(machine, posix.dirname(abs), 0o755);
    const mode = this.get(machine, abs)?.mode ?? 0o644;
    this.nodes.set(nodeKey(machine, abs), { kind: "file", mode, data: Buffer.from(data) });
    return { path: abs, parentMode };
  }

  remove(machine: string, path: string): void {
    for (const p of this.under(machine, path)) this.nodes.delete(nodeKey(machine, p));
  }

  handlers(): readonly (readonly [string, ExecHandler])[] {
    return [
      ["mkdir", ({ machine, args }) => this.mkdirCommand(machine, args)],
      ["mktemp", ({ machine, args }) => this.mktempCommand(machine, args)],
      ["chmod", ({ machine, args }) => this.chmodCommand(machine, args)],
      ["rm", ({ machine, args }) => this.removeCommand(machine, args)],
      ["rmdir", ({ machine, args }) => this.removeCommand(machine, args)],
    ];
  }

  private mkdirCommand(machine: string, args: readonly string[]): ExecOut {
    let mode = 0o755;
    const paths: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (arg === "--mode" || /^-[a-z]*m$/u.test(arg)) {
        mode = parseMode(args[i + 1] ?? "", 0o755);
        i += 1;
      } else if (arg.startsWith("--mode=")) {
        mode = parseMode(arg.slice("--mode=".length), 0o755);
      } else if (!arg.startsWith("-")) {
        paths.push(arg);
      }
    }
    for (const path of paths) this.mkdir(machine, path, mode);
    return {};
  }

  private mktempCommand(machine: string, args: readonly string[]): ExecOut {
    let base: string | null = null;
    let template: string | null = null;
    let wantsDir = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (arg === "-p") {
        base = args[i + 1] ?? DEFAULT_TMP;
        i += 1;
      } else if (arg.startsWith("--tmpdir=")) {
        base = arg.slice("--tmpdir=".length);
      } else if (arg === "--tmpdir" || arg === "-t") {
        base ??= DEFAULT_TMP;
      } else if (arg === "--directory" || /^-[a-z]*d[a-z]*$/u.test(arg)) {
        wantsDir = true;
      } else if (!arg.startsWith("-")) {
        template = arg;
      }
    }
    this.tempCount += 1;
    const unique = String(this.tempCount).padStart(6, "0");
    const name = (template ?? "tmp.XXXXXXXXXX").replace(/X+$/u, (xs) => unique.padStart(xs.length, "0").slice(-xs.length));
    const path = absolutePath(posix.isAbsolute(name) ? name : posix.join(base ?? DEFAULT_TMP, name));
    if (wantsDir) {
      this.mkdir(machine, path, 0o700);
    } else {
      this.mkdir(machine, posix.dirname(path), 0o755);
      this.nodes.set(nodeKey(machine, path), { kind: "file", mode: 0o600, data: Buffer.alloc(0) });
    }
    return { stdout: `${path}\n` };
  }

  private chmodCommand(machine: string, args: readonly string[]): ExecOut {
    const [spec = "", ...paths] = operands(args.filter((a) => a !== "-R"));
    for (const path of paths) {
      const node = this.get(machine, path);
      if (node === undefined) return { code: 1, stderr: `chmod: ${path}: No such file or directory\n` };
      this.nodes.set(nodeKey(machine, absolutePath(path)), { ...node, mode: parseMode(spec, node.mode) });
    }
    return {};
  }

  private removeCommand(machine: string, args: readonly string[]): ExecOut {
    for (const path of operands(args)) this.remove(machine, path);
    return {};
  }
}
