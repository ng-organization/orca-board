// #874 验收测试夹具（一）：一台假远端设备的内存文件系统 + 远端命令词表（词表清单写在 work-groups-874-quote-sync.test.ts 文件头）。
// 纯内存，不碰本机磁盘、不起子进程；路径一律是假设备上的 posix 路径（家目录形如 /home/orca-<设备名>）。
// 照真实 POSIX：文件、目录都有 mode 与 inode 编号 ino；mv 保留源 ino，`>` 写已有文件保留原 ino（就地改写），所以原子替换看得出来。
//   - 新建文件 0666 & ~umask、新建目录 0777 & ~umask（默认 umask 022）；mkdir -m 只管最后一层。
//   - 故障开关：readOnlyHome = 家目录及其下面一律不让新建/删/改名/改权限（Permission denied）；
//     ignoreChmod = 设备不认权限（chmod 回成功但不生效，新建文件一律 0644、目录一律 0755）。
//   - 每次 mv 都记进 moves（src、dst、当时 src 的权限），供测试判定「先拼成 0600 临时文件再 mv」。
import { createHash } from "node:crypto";
import { posix } from "node:path";

interface FsNode {
  readonly kind: "dir" | "file";
  mode: number;
  readonly ino: number;
  data: Buffer;
}

export interface FileView {
  readonly path: string;
  readonly mode: number;
  readonly ino: number;
  readonly data: Buffer;
}

export interface MoveRecord {
  readonly src: string;
  readonly dst: string;
  readonly srcMode: number;
}

export interface CmdResult {
  readonly code: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export interface CmdContext {
  readonly cwd: string;
  umask: number;
  readonly os: "Darwin" | "Linux";
}

export class FsError extends Error {}

export class FakeRemoteFs {
  readonly home: string;
  readonly moves: MoveRecord[] = [];
  readonly faults = { readOnlyHome: false, ignoreChmod: false };
  readonly #nodes = new Map<string, FsNode>();
  #nextIno = 100;

  constructor(home: string) {
    this.home = home;
    for (const dir of ["/", "/home", "/tmp", home]) this.#nodes.set(dir, this.#make("dir", dir === "/tmp" ? 0o1777 : 0o755));
  }

  resolve(path: string, cwd?: string): string {
    return posix.resolve(cwd ?? this.home, path);
  }

  get(path: string): FileView | undefined {
    const node = this.#nodes.get(path);
    return node === undefined ? undefined : { path, mode: node.mode, ino: node.ino, data: node.data };
  }

  isDir(path: string): boolean {
    return this.#nodes.get(path)?.kind === "dir";
  }

  files(): readonly FileView[] {
    return [...this.#nodes.entries()]
      .filter(([, n]) => n.kind === "file")
      .map(([path, n]) => ({ path, mode: n.mode, ino: n.ino, data: n.data }));
  }

  mkdir(path: string, mode: number, parents: boolean, umask: number): void {
    const existing = this.#nodes.get(path);
    if (existing !== undefined) {
      if (existing.kind === "dir" && parents) return;
      throw new FsError(`mkdir: ${path}: File exists`);
    }
    const parent = posix.dirname(path);
    if (!this.isDir(parent)) {
      if (!parents) throw new FsError(`mkdir: ${parent}: No such file or directory`);
      this.mkdir(parent, 0o777 & ~umask, true, umask);
    }
    this.#guard(path);
    this.#nodes.set(path, this.#make("dir", this.faults.ignoreChmod ? 0o755 : mode));
  }

  /** `>`（append = false，保留已有 ino 就地改写）或 `>>`；文件不存在时按 mode 新建。 */
  write(path: string, data: Buffer, mode: number, append: boolean): void {
    const existing = this.#nodes.get(path);
    if (existing?.kind === "dir") throw new FsError(`${path}: Is a directory`);
    this.#guard(path);
    if (existing !== undefined) {
      existing.data = append ? Buffer.concat([existing.data, data]) : Buffer.from(data);
      return;
    }
    if (!this.isDir(posix.dirname(path))) throw new FsError(`${path}: No such file or directory`);
    const node = this.#make("file", this.faults.ignoreChmod ? 0o644 : mode);
    node.data = Buffer.from(data);
    this.#nodes.set(path, node);
  }

  read(path: string): Buffer {
    const node = this.#nodes.get(path);
    if (node === undefined) throw new FsError(`${path}: No such file or directory`);
    if (node.kind === "dir") throw new FsError(`${path}: Is a directory`);
    return node.data;
  }

  chmod(path: string, mode: number): void {
    const node = this.#nodes.get(path);
    if (node === undefined) throw new FsError(`chmod: ${path}: No such file or directory`);
    this.#guard(path);
    if (!this.faults.ignoreChmod) node.mode = mode;
  }

  rename(src: string, rawDst: string): void {
    const node = this.#nodes.get(src);
    if (node === undefined) throw new FsError(`mv: ${src}: No such file or directory`);
    const dst = this.isDir(rawDst) ? posix.join(rawDst, posix.basename(src)) : rawDst;
    if (!this.isDir(posix.dirname(dst))) throw new FsError(`mv: ${dst}: No such file or directory`);
    if (node.kind === "dir" || this.isDir(dst)) throw new FsError(`mv: ${dst}: directory moves are not supported`);
    this.#guard(src);
    this.#guard(dst);
    this.moves.push({ src, dst, srcMode: node.mode });
    this.#nodes.delete(src);
    this.#nodes.set(dst, node);
  }

  remove(path: string, recursive: boolean): void {
    const node = this.#nodes.get(path);
    if (node === undefined) throw new FsError(`rm: ${path}: No such file or directory`);
    if (node.kind === "dir" && !recursive) throw new FsError(`rm: ${path}: is a directory`);
    if (path === "/" || path === "/home" || path === this.home) {
      throw new FsError(`rm: refusing to remove ${path}`);
    }
    this.#guard(path);
    for (const key of [...this.#nodes.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.#nodes.delete(key);
    }
  }

  rmdir(path: string): void {
    if (!this.isDir(path)) throw new FsError(`rmdir: ${path}: Not a directory`);
    if ([...this.#nodes.keys()].some((key) => key.startsWith(`${path}/`))) {
      throw new FsError(`rmdir: ${path}: Directory not empty`);
    }
    this.remove(path, true);
  }

  #make(kind: FsNode["kind"], mode: number): FsNode {
    this.#nextIno += 1;
    return { kind, mode, ino: this.#nextIno, data: Buffer.alloc(0) };
  }

  #guard(path: string): void {
    if (this.faults.readOnlyHome && (path === this.home || path.startsWith(`${this.home}/`))) {
      throw new FsError(`${path}: Permission denied`);
    }
  }
}

const done = (out: string | Buffer = ""): CmdResult => ({
  code: 0,
  stdout: Buffer.isBuffer(out) ? out : Buffer.from(out, "utf8"),
  stderr: "",
});
const failed = (message: string, code = 1): CmdResult => ({ code, stdout: Buffer.alloc(0), stderr: `${message}\n` });

function octal(raw: string | undefined): number | null {
  return raw !== undefined && /^0?[0-7]{3}$/u.test(raw) ? Number.parseInt(raw, 8) : null;
}

/** 把 -rf / -f / -p 这类短开关拆开；遇到 `--` 或第一个非开关参数为止。 */
function splitFlags(args: readonly string[]): { readonly flags: ReadonlySet<string>; readonly rest: readonly string[] } {
  const flags = new Set<string>();
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") return { flags, rest: args.slice(index + 1) };
    if (!/^-[A-Za-z]+$/u.test(arg)) break;
    for (const ch of arg.slice(1)) flags.add(ch);
  }
  return { flags, rest: args.slice(index) };
}

function mkdirCmd(fs: FakeRemoteFs, args: readonly string[], ctx: CmdContext): CmdResult {
  let parents = false;
  let mode: number | null = null;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const glued = /^-(p?)m(\d+)$/u.exec(arg);
    if (arg === "-p") parents = true;
    else if (arg === "-m" || arg === "-pm") {
      parents ||= arg === "-pm";
      mode = octal(args[i + 1]);
      i += 1;
    } else if (glued !== null) {
      parents ||= glued[1] === "p";
      mode = octal(glued[2]);
    } else if (arg.startsWith("-")) return failed(`mkdir: unsupported option ${arg}`, 2);
    else paths.push(fs.resolve(arg, ctx.cwd));
  }
  if ((args.includes("-m") || args.includes("-pm")) && mode === null) return failed("mkdir: invalid mode", 2);
  for (const path of paths) fs.mkdir(path, mode ?? (0o777 & ~ctx.umask), parents, ctx.umask);
  return done();
}

function rmCmd(fs: FakeRemoteFs, args: readonly string[], ctx: CmdContext): CmdResult {
  const { flags, rest } = splitFlags(args);
  const force = flags.has("f");
  for (const raw of rest) {
    const path = fs.resolve(raw, ctx.cwd);
    if (fs.get(path) === undefined && force) continue;
    fs.remove(path, flags.has("r") || flags.has("R"));
  }
  return done();
}

function shaCmd(fs: FakeRemoteFs, paths: readonly string[], ctx: CmdContext): CmdResult {
  const lines = paths.map((raw) => {
    const digest = createHash("sha256").update(fs.read(fs.resolve(raw, ctx.cwd))).digest("hex");
    return `${digest}  ${raw}\n`;
  });
  return done(lines.join(""));
}

function statCmd(fs: FakeRemoteFs, args: readonly string[], ctx: CmdContext): CmdResult {
  const wanted = ctx.os === "Darwin" ? ["-f", "%Lp"] : ["-c", "%a"];
  if (args.length !== 3 || args[0] !== wanted[0] || args[1] !== wanted[1]) {
    return failed(`stat: unsupported arguments for ${ctx.os}: ${args.join(" ")}`, 2);
  }
  const node = fs.get(fs.resolve(args[2] ?? "", ctx.cwd));
  if (node === undefined) return failed(`stat: ${args[2] ?? ""}: No such file or directory`);
  return done(`${(node.mode & 0o7777).toString(8)}\n`);
}

function testCmd(fs: FakeRemoteFs, args: readonly string[], ctx: CmdContext): CmdResult {
  const [flag, raw] = args;
  const node = raw === undefined ? undefined : fs.get(fs.resolve(raw, ctx.cwd));
  const kindOk: Readonly<Record<string, boolean>> = {
    "-e": node !== undefined,
    "-f": node !== undefined && !fs.isDir(node.path),
    "-d": node !== undefined && fs.isDir(node.path),
    "-s": node !== undefined && !fs.isDir(node.path) && node.data.length > 0,
  };
  const hit = flag === undefined ? undefined : kindOk[flag];
  if (hit === undefined || args.length !== 2) return failed(`test: unsupported expression ${args.join(" ")}`, 2);
  return { code: hit ? 0 : 1, stdout: Buffer.alloc(0), stderr: "" };
}

type Handler = (fs: FakeRemoteFs, args: readonly string[], ctx: CmdContext) => CmdResult;

const COMMANDS: Readonly<Record<string, Handler>> = {
  mkdir: mkdirCmd,
  rm: rmCmd,
  rmdir: (fs, args, ctx) => {
    for (const raw of args) fs.rmdir(fs.resolve(raw, ctx.cwd));
    return done();
  },
  chmod: (fs, args, ctx) => {
    const { rest } = splitFlags(args);
    const mode = octal(rest[0]);
    if (mode === null || rest.length < 2) return failed(`chmod: only octal modes are supported: ${args.join(" ")}`, 2);
    for (const raw of rest.slice(1)) fs.chmod(fs.resolve(raw, ctx.cwd), mode);
    return done();
  },
  mv: (fs, args, ctx) => {
    const { rest } = splitFlags(args);
    if (rest.length !== 2) return failed("mv: expected exactly <src> <dst>", 2);
    fs.rename(fs.resolve(rest[0] ?? "", ctx.cwd), fs.resolve(rest[1] ?? "", ctx.cwd));
    return done();
  },
  cat: (fs, args, ctx) => done(Buffer.concat(splitFlags(args).rest.map((raw) => fs.read(fs.resolve(raw, ctx.cwd))))),
  sha256sum: (fs, args, ctx) => shaCmd(fs, splitFlags(args).rest, ctx),
  shasum: (fs, args, ctx) => (args[0] === "-a" && args[1] === "256" ? shaCmd(fs, args.slice(2), ctx) : failed("shasum: -a 256 only", 2)),
  stat: statCmd,
  test: testCmd,
  uname: (...[, args, ctx]) => (args.length === 0 || (args.length === 1 && args[0] === "-s") ? done(`${ctx.os}\n`) : failed("uname: unsupported", 2)),
  printenv: (fs, args) => (args.length === 1 && args[0] === "HOME" ? done(`${fs.home}\n`) : failed("printenv: only HOME", 1)),
  true: () => done(), false: () => failed("", 1),
};

/** 跑一条「argv 直接执行、不经 shell」的远端命令；程序名按 basename 认，词表外的一律 127。 */
export function runRemoteArgv(fs: FakeRemoteFs, argv: readonly string[], ctx: CmdContext): CmdResult {
  const program = posix.basename(argv[0] ?? "");
  const handler = COMMANDS[program];
  if (handler === undefined) return failed(`${program}: command not found`, 127);
  try {
    return handler(fs, argv.slice(1), ctx);
  } catch (err: unknown) {
    if (err instanceof FsError) return failed(err.message);
    throw err;
  }
}
