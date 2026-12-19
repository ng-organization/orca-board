// #874 验收测试夹具（二）：假远端设备上的「sh -c」小子集，给远端拼装分片这类必须重定向的步骤用。
// 只认下面这些（其余一律退出码 2，stderr 写明「unsupported」，免得实现误以为成功）：
//   - argv = ["sh" | "bash" | "/bin/sh", "-c", <脚本>, <$0>, <$1>, …]
//   - 简单命令用 `&&`、`||`、`;`、换行连接；`#` 开头的注释
//   - 单引号、双引号、反斜杠转义；`$0`…`$9`、`${N}`、`"$@"`（展开成 $1… 各自一个词）、`$HOME` / `${HOME}`、词首 `~/`
//   - 重定向：`> 文件`、`>> 文件`、`> /dev/null`、`2> /dev/null`（先开文件再跑命令，和真 shell 一样）
//   - 内建：`set -e` / `set -eu`（简化：命令失败后遇到 `;` 或换行就停）、`umask NNN`、`exit [N]`、`:`
//   - 命令本身走 work-groups-874-remote-fs-test-fixture.ts 的词表（mkdir、chmod、mv、rm、cat、sha256sum…）
//   不支持：管道 `|`、`$(...)`、反引号、`<`、`2>&1`、`if` / `for` / 函数、变量赋值。
import { posix } from "node:path";
import {
  FsError, runRemoteArgv, type CmdContext, type CmdResult, type FakeRemoteFs,
} from "./work-groups-874-remote-fs-test-fixture.ts";

type Sep = "&&" | "||" | ";";
type Op = Sep | ">" | ">>" | "2>";
type Token = string | { readonly op: Op };

class ShellUnsupported extends Error {}

class Lexer {
  readonly tokens: Token[] = [];
  readonly #src: string;
  readonly #args: readonly string[];
  readonly #home: string;
  #i = 0;
  #cur: string | null = null;
  readonly #handlers: Readonly<Record<string, () => void>> = {
    " ": () => { this.#blank(); },
    "\t": () => { this.#blank(); },
    "\n": () => { this.#op(";", 1); },
    ";": () => { this.#op(";", 1); },
    "#": () => { this.#hash(); },
    "&": () => { this.#pair("&", "&&", "background jobs"); },
    "|": () => { this.#pair("|", "||", "pipes"); },
    ">": () => { this.#gt(); },
    "'": () => { this.#single(); },
    '"': () => { this.#double(); },
    "\\": () => { this.#append(this.#src[this.#i + 1] ?? ""); this.#i += 2; },
    $: () => { this.#dollar(false); },
  };

  constructor(src: string, args: readonly string[], home: string) {
    this.#src = src;
    this.#args = args;
    this.#home = home;
  }

  run(): Token[] {
    while (this.#i < this.#src.length) {
      const ch = this.#src[this.#i] ?? "";
      if ("<()`{}".includes(ch)) throw new ShellUnsupported(`unsupported shell syntax "${ch}"`);
      const handler = this.#handlers[ch];
      if (handler !== undefined) handler();
      else if (ch === "~" && this.#cur === null && "/ \t\n".includes(this.#src[this.#i + 1] ?? " ")) {
        this.#append(this.#home);
        this.#i += 1;
      } else {
        this.#append(ch);
        this.#i += 1;
      }
    }
    this.#end();
    return this.tokens;
  }

  #append(text: string): void {
    this.#cur = (this.#cur ?? "") + text;
  }

  #end(): void {
    if (this.#cur !== null) this.tokens.push(this.#cur);
    this.#cur = null;
  }

  #blank(): void {
    this.#end();
    this.#i += 1;
  }

  #op(op: Op, width: number): void {
    this.#end();
    this.tokens.push({ op });
    this.#i += width;
  }

  #hash(): void {
    if (this.#cur !== null) {
      this.#append("#");
      this.#i += 1;
      return;
    }
    while (this.#i < this.#src.length && this.#src[this.#i] !== "\n") this.#i += 1;
  }

  #pair(ch: string, op: Sep, what: string): void {
    if (this.#src[this.#i + 1] !== ch) throw new ShellUnsupported(`${what} are not supported`);
    this.#op(op, 2);
  }

  #gt(): void {
    const next = this.#src[this.#i + 1];
    if (next === "&") throw new ShellUnsupported("fd duplication (>&) is not supported");
    if (this.#cur === "2") {
      this.#cur = null;
      this.#op("2>", 1);
      return;
    }
    this.#op(next === ">" ? ">>" : ">", next === ">" ? 2 : 1);
  }

  #single(): void {
    const close = this.#src.indexOf("'", this.#i + 1);
    if (close < 0) throw new ShellUnsupported("unterminated single quote");
    this.#append(this.#src.slice(this.#i + 1, close));
    this.#i = close + 1;
  }

  #double(): void {
    this.#i += 1;
    this.#append("");
    while (this.#i < this.#src.length && this.#src[this.#i] !== '"') {
      const ch = this.#src[this.#i] ?? "";
      const next = this.#src[this.#i + 1];
      if (ch === "$") this.#dollar(true);
      else if (ch === "\\" && next !== undefined && '"\\$`'.includes(next)) {
        this.#append(next);
        this.#i += 2;
      } else {
        this.#append(ch);
        this.#i += 1;
      }
    }
    if (this.#i >= this.#src.length) throw new ShellUnsupported("unterminated double quote");
    this.#i += 1;
  }

  #dollar(quoted: boolean): void {
    const rest = this.#src.slice(this.#i + 1);
    const match = /^(?:\{(\w+)\}|(\d|@|HOME\b))/u.exec(rest);
    if (match === null) throw new ShellUnsupported(`unsupported expansion near "$${rest.slice(0, 8)}"`);
    const name = match[1] ?? match[2] ?? "";
    this.#i += 1 + match[0].length;
    if (name === "@") {
      if (this.#cur !== null && this.#cur !== "") throw new ShellUnsupported(`"$@" must be a word on its own`);
      this.#cur = null;
      this.tokens.push(...this.#args.slice(1));
      if (!quoted) this.#end();
      return;
    }
    if (name === "HOME") this.#append(this.#home);
    else if (/^\d$/u.test(name)) this.#append(this.#args[Number(name)] ?? "");
    else throw new ShellUnsupported(`unsupported variable "${name}"`);
  }
}

interface SimpleCommand {
  readonly sep: Sep;
  readonly words: string[];
  out: { readonly path: string; readonly append: boolean } | null;
}

const isRedirect = (op: Op): op is ">" | ">>" | "2>" => op === ">" || op === ">>" || op === "2>";

function applyRedirect(cur: SimpleCommand, op: ">" | ">>" | "2>", target: Token | undefined): void {
  if (typeof target !== "string") throw new ShellUnsupported("redirection without a target");
  if (op === "2>" && target !== "/dev/null") throw new ShellUnsupported("stderr may only go to /dev/null");
  if (op !== "2>") cur.out = { path: target, append: op === ">>" };
}

function parse(tokens: readonly Token[]): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let cur: SimpleCommand = { sep: ";", words: [], out: null };
  const isEmpty = (): boolean => cur.words.length === 0 && cur.out === null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (typeof token === "string") cur.words.push(token);
    else if (isRedirect(token.op)) {
      applyRedirect(cur, token.op, tokens[i + 1]);
      i += 1;
    } else if (isEmpty()) {
      if (token.op !== ";") cur = { ...cur, sep: token.op };
    } else {
      commands.push(cur);
      cur = { sep: token.op, words: [], out: null };
    }
  }
  if (!isEmpty()) commands.push(cur);
  return commands;
}

interface ShellState {
  errexit: boolean;
  code: number;
  readonly stdout: Buffer[];
  readonly stderr: string[];
}

/** 跑一条简单命令；返回 true 表示脚本该结束了（exit）。 */
function runSimple(fs: FakeRemoteFs, cmd: SimpleCommand, ctx: CmdContext, st: ShellState): boolean {
  const [name = "", ...rest] = cmd.words;
  if (name === "exit") {
    st.code = rest[0] === undefined ? st.code : Number(rest[0]);
    return true;
  }
  const target = cmd.out === null || cmd.out.path === "/dev/null" ? null : fs.resolve(cmd.out.path, ctx.cwd);
  try {
    if (target !== null) fs.write(target, Buffer.alloc(0), 0o666 & ~ctx.umask, cmd.out?.append === true);
  } catch (err: unknown) {
    if (!(err instanceof FsError)) throw err;
    st.code = 1;
    st.stderr.push(`sh: ${err.message}\n`);
    return false;
  }
  const result = runBuiltinOrArgv(fs, cmd.words, ctx, st);
  st.code = result.code;
  st.stderr.push(result.stderr);
  if (target !== null) fs.write(target, result.stdout, 0o666 & ~ctx.umask, true);
  else if (cmd.out === null) st.stdout.push(result.stdout);
  return false;
}

function runBuiltinOrArgv(fs: FakeRemoteFs, words: readonly string[], ctx: CmdContext, st: ShellState): CmdResult {
  const [name = "", ...rest] = words;
  const okResult: CmdResult = { code: 0, stdout: Buffer.alloc(0), stderr: "" };
  if (name === "set") {
    st.errexit ||= rest.some((flag) => /^-[a-z]*e/u.test(flag));
    return okResult;
  }
  if (name === "umask") {
    if (!/^0?[0-7]{3}$/u.test(rest[0] ?? "")) return { ...okResult, code: 2, stderr: "umask: octal only\n" };
    ctx.umask = Number.parseInt(rest[0] ?? "", 8);
    return okResult;
  }
  return words.length === 0 || name === ":" ? okResult : runRemoteArgv(fs, words, ctx);
}

function runShell(fs: FakeRemoteFs, script: string, args: readonly string[], ctx: CmdContext): CmdResult {
  let commands: SimpleCommand[];
  try {
    commands = parse(new Lexer(script, args, fs.home).run());
  } catch (err: unknown) {
    if (!(err instanceof ShellUnsupported)) throw err;
    return { code: 2, stdout: Buffer.alloc(0), stderr: `sh: ${err.message}\n` };
  }
  const st: ShellState = { errexit: false, code: 0, stdout: [], stderr: [] };
  for (const cmd of commands) {
    if (st.errexit && st.code !== 0 && cmd.sep === ";") break;
    if ((cmd.sep === "&&" && st.code !== 0) || (cmd.sep === "||" && st.code === 0)) continue;
    if (runSimple(fs, cmd, ctx, st)) break;
  }
  return { code: st.code, stdout: Buffer.concat(st.stdout), stderr: st.stderr.join("") };
}

/** 假设备执行一条 machine.exec：`sh -c` 走上面的小子集，其余按 argv 直接执行（不经 shell，`~` 不展开）。 */
export function runRemoteCommand(fs: FakeRemoteFs, argv: readonly string[], ctx: CmdContext): CmdResult {
  const program = posix.basename(argv[0] ?? "");
  if ((program === "sh" || program === "bash") && argv[1] === "-c") {
    return runShell(fs, argv[2] ?? "", argv.slice(3), { ...ctx });
  }
  return runRemoteArgv(fs, argv, ctx);
}
