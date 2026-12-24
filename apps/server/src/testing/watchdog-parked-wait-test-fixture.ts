// #1168 验收标准第 6 条的预写夹具：挂着后台等候的 Claude 终端（屏幕样子 + 真进程树 + 读 inspect 返回）。
// 后台、假 herdr-core、时钟沿用 watchdog-1168-test-fixture.ts；那份的判定解析不认本条的新原因名，这里另读。
//
// ── 对外约定（写代码的工人照此对齐；单子没写名字的在这里定）──────────────────────────────────────
// 1. 挂着等候：Claude 终端屏幕里，最末一句「✻ … · done <时刻> · N shell(s) still running」底下紧跟输入框
//    （上下两条横线夹着 ❯ 行；那句与输入框之间可夹一行靠右的灰字）。活着的直接子进程（不算 caffeinate）不少于 N 时
//    verdict = "healthy"、reasonKind = null、actionKind = "none"；满 [limits] background_wait_minutes 没有新输出照现有规矩判
//    silent_timeout（对接是 wake_self，别的是 escalate_parent）。
// 2. 条数对不上（屏幕 N 条多于活着的直接子进程）：
//      verdict = "stuck"，reasonKind = "lost_background_wait"（新原因名），非对接终端 actionKind = "escalate_parent"，
//      evidence.backgroundShells = { onScreen: N, alive: 活着几条 }（新证据字段），
//      confirmNextRound = true（新的结论字段：隔一轮还这样才叫；别的结论不带或为 false），
//      eventKey = 非空串：同一件事隔几次查都一样；终端有了新输出后再出的是另一件事，换一个。
// 3. 进程：终端 pid 是根进程。根不是 claude（外面包着启动器）时，数它底下那个 claude 进程的直接子进程。
//    pid 缺、进程不在、终端在别的电脑上，都算取不到进程：不给 lost_background_wait，也不带 confirmNextRound。
// ─────────────────────────────────────────────────────────────────────────────────────────────
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";
import { sendProcessGroupSignal } from "../adapters/bounded-command.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { RunningServer } from "../index.ts";
import { MIN, NOW, callWatchdog, claudeAt, herdrStatus, okText } from "./watchdog-1168-test-fixture.ts";

export const LOST_WAIT = "lost_background_wait";

// ── 屏幕 ────────────────────────────────────────────────────────────────────────────────────

const RULE = "─".repeat(60);
/** 靠右的灰字提示：前面一长串空格。 */
export const GREY_HINT = `${" ".repeat(160)}new task? /clear to save 301.2k tokens`;

/** 一轮做完、挂着 `count` 条后台命令时的那一句。 */
export const doneLine = (count: number, took = "11s", at = "4:14 PM"): string =>
  `✻ Baked for ${took} · done ${at} · ${String(count)} shell${count === 1 ? "" : "s"} still running`;

interface ScreenParts {
  /** 回答最后那一句。 */
  readonly said: string;
  /** 那句与输入框之间夹的行。 */
  readonly between?: readonly string[];
  /** 输入框那一行。 */
  readonly box?: string;
}

/** Claude Code 屏幕最底部：回答、那一句、输入框（上下横线）、状态栏。 */
export function claudeScreen({ said, between = [], box = "❯ " }: ScreenParts): string {
  return [
    "⏺ I will rebase once it has merged.", "", said, ...between, RULE, box, RULE,
    "  Opus 5.6 · effort high │ repo", "  ctx ███░░░░░░░  27% · 270k/1M", "  ⏵⏵ bypass permissions on · 2 shells · ↓ to manage",
  ].join("\n");
}

export const parkedScreen = (count: number): string => claudeScreen({ said: doneLine(count) });

// ── 终端 ────────────────────────────────────────────────────────────────────────────────────

/** `minutes` 分钟前起再没有新输出的 Claude 终端；pid 是测试起的真进程。 */
export function silentClaude(address: string, pid: number | null, minutes = 25, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return claudeAt(address, { pid, status_ms: NOW - minutes * MIN, ...patch });
}

/** 同上，但终端状态已经是 done。 */
export function doneClaude(address: string, pid: number | null, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return silentClaude(address, pid, 25, { status: herdrStatus("done", "claude-code"), ...patch });
}

// ── 真进程树 ────────────────────────────────────────────────────────────────────────────────

/**
 * 一个进程。"sleep" = 系统的 sleep（后台命令只有一条时，壳直接变成的那个程序）；
 * 别的名字是改了名的 sh：带 kids 就起好子进程后等着，不带就自己停住、底下什么都没有（带 exited 的那个是改了名的 perl）。
 * exited = 再带一个已经退出、还没被收走的子进程。
 */
interface Proc {
  readonly name: "claude" | "cswap" | "caffeinate" | "sh" | "sleep";
  readonly kids?: readonly Proc[];
  readonly exited?: boolean;
}

export const sleeper: Proc = { name: "sleep" };
export const sleepers = (count: number): Proc[] => Array.from({ length: count }, () => sleeper);
/** 一个 claude 进程，直接子进程就是给的这些。 */
export const claude = (...kids: Proc[]): Proc => ({ name: "claude", kids });

const cleanups: (() => void)[] = [];

export function stopProcessTrees(): void {
  while (cleanups.length > 0) cleanups.pop()?.();
}

const SHELL_NAMES = ["claude", "cswap", "caffeinate"] as const;

function newWorkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-1168-parked-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const name of SHELL_NAMES) symlinkSync("/bin/sh", join(dir, name));
  execFileSync("mkfifo", [join(dir, "never")]);
  return dir;
}

/**
 * 带一个已退出子进程的父进程用 perl，不用壳：壳起完子进程什么时候顺手收走由不得测试，perl 不调 wait 就一直不收。
 * 继承到「忽略 SIGCHLD」时系统会替它收，所以先改回默认。
 */
function neverReaps(name: Proc["name"], kids: readonly (readonly string[])[], dir: string, counter: { next: number }): readonly [string, ...string[]] {
  const path = join(mkdtempSync(join(dir, "never-reaps-")), name);
  symlinkSync("/usr/bin/perl", path);
  const script = join(dir, `proc-${String(counter.next++)}.pl`);
  const starts = kids.map((kid) => `start(${kid.map((word) => `'${word}'`).join(", ")});`);
  writeFileSync(script, `${[
    "$SIG{CHLD} = 'DEFAULT';",
    // 带命令的子进程换成那个命令，不带的当场退出。
    "sub start { my $pid = fork; die 'fork failed' unless defined $pid; return if $pid; exec { $_[0] } @_ if @_; exit 0; }",
    ...starts,
    "start();",
    "sleep 600;",
  ].join("\n")}\n`, "utf8");
  return [path, script];
}

/** 写好 `proc` 要跑的脚本，返回起它用的命令。 */
function commandFor(proc: Proc, dir: string, counter: { next: number }): readonly [string, ...string[]] {
  if (proc.name === "sleep") return ["sleep", "600"];
  const kids = (proc.kids ?? []).map((kid) => commandFor(kid, dir, counter));
  if (proc.exited === true) return neverReaps(proc.name, kids, dir, counter);
  const block = [`exec 3<>'${join(dir, "never")}'`, "read line <&3"];
  const lines = kids.length > 0 ? [...kids.map((kid) => `${kid.map((word) => `'${word}'`).join(" ")} &`), "wait"] : block;
  const script = join(dir, `proc-${String(counter.next++)}.sh`);
  writeFileSync(script, `${lines.join("\n")}\n`, "utf8");
  return [proc.name === "sh" ? "/bin/sh" : join(dir, proc.name), script];
}

/** 这棵树里应当看得到的进程名（已退出的记作 "exited"）。 */
function expectedNames(proc: Proc): string[] {
  return [proc.name, ...(proc.exited === true ? ["exited"] : []), ...(proc.kids ?? []).flatMap(expectedNames)];
}

interface Running {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

function groupMembers(pgid: number): Running[] {
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,args="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const [pid = "", ppid = "", group = "", stat = "", program = ""] = line.trim().split(/\s+/u);
    if (Number(group) !== pgid) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), name: stat.startsWith("Z") ? "exited" : basename(program) }];
  });
}

const SETTLE = { timeout: 3_000, interval: 20 } as const;

interface Tree {
  /** 根进程号：当终端的 pid 用。 */
  readonly pid: number;
  /** 杀掉名叫 `name` 的一个进程（本树自己起的），等它从进程表里消失。 */
  readonly killOne: (name: Proc["name"]) => Promise<void>;
}

/** 起一棵真进程树，等它长齐了才返回；stopProcessTrees 时整组杀掉。 */
export async function spawnTree(root: Proc): Promise<Tree> {
  const dir = newWorkDir();
  const [program, ...args] = commandFor(root, dir, { next: 0 });
  const child = spawn(program, args, { detached: true, stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("failed to spawn a process tree");
  child.unref();
  cleanups.push(() => { sendProcessGroupSignal(pid, "SIGKILL", true); });
  const wanted = expectedNames(root).sort();
  await vi.waitFor(() => {
    const seen = groupMembers(pid).map((member) => member.name).sort();
    if (seen.join() !== wanted.join()) throw new Error(`process tree is [${seen.join()}], want [${wanted.join()}]`);
  }, SETTLE);
  const killOne = async (name: Proc["name"]): Promise<void> => {
    const target = groupMembers(pid).find((member) => member.name === name && member.pid !== pid);
    if (target === undefined) throw new Error(`no ${name} below the root`);
    process.kill(target.pid, "SIGKILL");
    await vi.waitFor(() => {
      if (groupMembers(pid).some((member) => member.pid === target.pid && member.name !== "exited")) throw new Error(`${name} is still running`);
    }, SETTLE);
  };
  return { pid, killOne };
}

/** 一个已经退出、进程表里查不到了的进程号。 */
export async function goneProcessId(): Promise<number> {
  const child = spawn("true", [], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("failed to spawn true");
  await once(child, "exit");
  return pid;
}

// ── inspect 返回 ────────────────────────────────────────────────────────────────────────────

const ParkedVerdictSchema = z.looseObject({
  address: z.string(),
  verdict: z.enum(["healthy", "stuck"]),
  reasonKind: z.string().nullable(),
  actionKind: z.string(),
  eventKey: z.string().min(1).nullish(),
  confirmNextRound: z.boolean().optional(),
  evidence: z.looseObject({ backgroundShells: z.looseObject({ onScreen: z.number().int(), alive: z.number().int() }).nullish() }),
});
type ParkedVerdict = z.infer<typeof ParkedVerdictSchema>;

const ParkedInspectSchema = z.looseObject({ terminals: z.array(ParkedVerdictSchema) });

/** 查一次，按 herdr 地址取结论。 */
export async function inspectByAddress(server: RunningServer): Promise<(address: string) => ParkedVerdict> {
  const text = okText(await callWatchdog(server, "inspect"), "watchdog.inspect");
  const { terminals } = parseJson(text, ParkedInspectSchema);
  return (address) => {
    const found = terminals.find((t) => t.address === address);
    if (found === undefined) throw new Error(`inspect has no verdict for ${address}; got [${terminals.map((t) => t.address).join(", ")}]`);
    return found;
  };
}

/** 判定要点：判没判卡住、什么原因、要不要隔一轮再叫。 */
export function gist(v: ParkedVerdict): { readonly verdict: string; readonly reasonKind: string | null; readonly confirmNextRound: boolean } {
  return { verdict: v.verdict, reasonKind: v.reasonKind, confirmNextRound: v.confirmNextRound === true };
}

export const FINE = { verdict: "healthy", reasonKind: null, confirmNextRound: false } as const;
export const SILENT = { verdict: "stuck", reasonKind: "silent_timeout", confirmNextRound: false } as const;
export const LOST = { verdict: "stuck", reasonKind: LOST_WAIT, confirmNextRound: true } as const;

export const lostCounts = (v: ParkedVerdict): unknown => v.evidence.backgroundShells;
