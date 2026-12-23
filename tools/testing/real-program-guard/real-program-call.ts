// 一次 child_process 调用要不要拦、参数改成什么样。只算，不起进程。
import { basename, delimiter, isAbsolute, resolve } from "node:path";
import { DEFAULT_TAILSCALE_BIN } from "@orca-board/host-runtime";
import { guardChildEnv, type RealProgramGuardContext } from "./real-program-env.ts";
import {
  dirHoldsRealProgram,
  isExecutableFile,
  isImplicitMacosAppFallback,
  isRealProgram,
  type EnvMap,
} from "./real-program-list.ts";

export type ChildProcessMethod = "spawn" | "spawnSync" | "exec" | "execSync" | "execFile" | "execFileSync" | "fork";

export type GuardedCall =
  | { readonly blockedPath: string }
  | { readonly blockedPath: null; readonly args: readonly unknown[] };

/** 会把自己的参数当命令跑的程序。 */
const COMMAND_RUNNERS: ReadonlySet<string> = new Set(["sh", "bash", "dash", "zsh", "ksh", "env", "nohup", "timeout"]);
const SHELL_WORD_BREAK = /[\s;&|()<>'"`$=]+/u;

function isOptionsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toEnvMap(raw: unknown): EnvMap {
  if (!isOptionsObject(raw)) return process.env;
  return Object.fromEntries(Object.entries(raw)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]));
}

interface SplitCall {
  readonly head: readonly unknown[];
  readonly options: Record<string, unknown> | null;
  readonly tail: readonly unknown[];
}

/** 把参数拆成「选项之前、选项、选项之后」。省掉的参数表补成空数组，后面那层包装才认得出选项在哪。 */
function splitCall(method: ChildProcessMethod, args: readonly unknown[]): SplitCall {
  let head = args.slice(0, 1);
  let rest = args.slice(1);
  if (method !== "exec" && method !== "execSync") {
    const list = rest[0];
    if (Array.isArray(list)) {
      head = [args[0], list];
      rest = rest.slice(1);
    } else {
      head = [args[0], []];
      if (list === undefined || list === null) rest = rest.slice(1);
    }
  }
  const [first] = rest;
  if (isOptionsObject(first)) return { head, options: first, tail: rest.slice(1) };
  return { head, options: null, tail: first === undefined || first === null ? rest.slice(1) : rest };
}

function findRealInCommandText(text: string, ctx: RealProgramGuardContext): string | null {
  return text.split(SHELL_WORD_BREAK).find((word) => isAbsolute(word) && isRealProgram(word, ctx.list)) ?? null;
}

/** 这次调用里会被当命令跑的文字；没有时回 null。 */
function shellTextOf(method: ChildProcessMethod, file: string, list: readonly unknown[], options: SplitCall["options"]): string | null {
  const viaShell = method === "exec" || method === "execSync"
    || (method !== "fork" && Boolean(options?.["shell"]));
  if (viaShell || COMMAND_RUNNERS.has(basename(file))) return [file, ...list.map(String)].join(" ");
  return null;
}

type ProgramVerdict = { readonly kind: "blocked"; readonly path: string } | { readonly kind: "use"; readonly file: string };

/** 直接起的程序：真的就拦；会找到替身的裸名字换成替身的绝对路径，系统就不会跳过它接着往后找。 */
function judgeProgram(file: string, cwd: string, env: EnvMap, ctx: RealProgramGuardContext): ProgramVerdict {
  const { quietDir, quietBin } = ctx.standIns;
  if (file.includes("/")) {
    if (isImplicitMacosAppFallback(file, env)) return { kind: "use", file: quietBin };
    return isRealProgram(resolve(cwd, file), ctx.list) ? { kind: "blocked", path: file } : { kind: "use", file };
  }
  if (file.toLowerCase() !== DEFAULT_TAILSCALE_BIN) return { kind: "use", file };
  const path = env["PATH"];
  if (path === undefined) return { kind: "use", file: quietBin };
  for (const dir of path.split(delimiter)) {
    if (dir === quietDir) return { kind: "use", file: quietBin };
    const candidate = resolve(cwd, dir, file);
    if (dirHoldsRealProgram(dir, ctx.list)) return { kind: "blocked", path: candidate };
    if (isExecutableFile(candidate)) break;
  }
  return { kind: "use", file };
}

export function guardCall(method: ChildProcessMethod, args: readonly unknown[], ctx: RealProgramGuardContext): GuardedCall {
  const { head, options, tail } = splitCall(method, args);
  const env = toEnvMap(options?.["env"]);
  const rawCwd = options?.["cwd"];
  const cwd = typeof rawCwd === "string" ? rawCwd : process.cwd();
  const [rawFile, rawList] = head;
  const list: readonly unknown[] = Array.isArray(rawList) ? rawList : [];
  let nextHead = head;
  // file 也可能是 URL（fork）或 child_process 自己会报错的东西，那些不归这里管。
  if (typeof rawFile === "string" && method !== "fork") {
    const shellText = shellTextOf(method, rawFile, list, options);
    const inText = shellText === null ? null : findRealInCommandText(shellText, ctx);
    if (inText !== null) return { blockedPath: inText };
    const isCommandText = method === "exec" || method === "execSync" || Boolean(options?.["shell"]);
    if (!isCommandText) {
      const verdict = judgeProgram(rawFile, cwd, env, ctx);
      if (verdict.kind === "blocked") return { blockedPath: verdict.path };
      nextHead = [verdict.file, ...head.slice(1)];
    }
  }
  const nextEnv = guardChildEnv(env, ctx);
  const nextOptions = nextEnv === env ? options : { ...options, env: nextEnv };
  return { blockedPath: null, args: [...nextHead, ...(nextOptions === null ? [] : [nextOptions]), ...tail] };
}

export function touchedPathMessage(path: string, where: string): string {
  return `Blocked the real tailscale at ${path} (${where}): tests must never run the Tailscale installed on this computer. `
    + `Write a fake tailscale in the test's own temp dir and point ORCA_TAILSCALE_BIN (or [tailscale].bin) at it, or put its directory first on PATH; `
    + `to test "not installed", leave ORCA_TAILSCALE_BIN unset and build PATH from process.env.PATH. (tools/testing/real-program-guard/)`;
}
