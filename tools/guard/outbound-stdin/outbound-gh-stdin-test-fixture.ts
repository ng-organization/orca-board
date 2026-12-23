// gh 标准输入检查的验收测试夹具：起真的入口进程，接真的管道、重定向的文件、终端，或一直不关的标准输入。
// 真 gh 换成只记参数和标准输入的假脚本；密钥、私人词、原话全是编的，不联网、不真发。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { getErrorCode } from "@orca-board/leak-scan";
import { buildFakeGitHubToken, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT, createOutboundGhFixture } from "../outbound-github/outbound-gh-test-fixture.ts";

export type SecretKind = "密钥" | "私人词" | "原话";

/** 三类不该发出去的内容，前后都垫了干净的字。 */
export const DIRTY_INPUT: Readonly<Record<SecretKind, string>> = {
  密钥: `前面一行\n值是 ${buildFakeGitHubToken()} 这个\n`,
  私人词: "前面一行\n机器 fake-host-alpha-88 上跑的\n",
  原话: `前面一行\n按要求：${QUOTE.ghBody}。\n`,
};

export const CLEAN_INPUT = "一段干净的说明\n第二行\n";

/** 内容怎么接到标准输入上：真管道，或者重定向进来的文件。 */
export type StdinSource = "管道" | "重定向的文件";
export const STDIN_SOURCES: readonly StdinSource[] = ["管道", "重定向的文件"];

/** 第一个参数是内容文件，后面是要起的命令；退出码是被测命令的。 */
const FEED_SCRIPT: Readonly<Record<StdinSource, string>> = {
  管道: 'input=$1; shift; cat "$input" | "$@"',
  重定向的文件: 'input=$1; shift; exec "$@" < "$input"',
};

/** 给后面的命令开一个没人打字的伪终端当标准输入，等它跑完，退出码照传。 */
const TERMINAL_SCRIPT =
  "import pty, subprocess, sys; keep, tty = pty.openpty(); sys.exit(subprocess.run(sys.argv[1:], stdin=tty).returncode)";

/** 设了它，假 gh 就不碰标准输入，跟真 gh 跑不读标准输入的命令时一样。 */
const SKIP_STDIN_ENV = { FAKE_GH_SKIP_STDIN: "1" } as const;

interface RealGhCall {
  readonly args: readonly string[];
  /** 假 gh 读到的字节；标准输入是终端、或这次不读时，记的是说明。 */
  readonly stdin: Buffer | "终端" | "没读";
}

export interface EntryRun {
  readonly code: number | null;
  readonly output: string;
  readonly calls: readonly RealGhCall[];
}

/** 把假 gh 收到的字节转成文字，比对不上时看得懂；只用在内容是文字的用例里。 */
export function callsAsText(run: EntryRun): ReadonlyArray<{ readonly args: readonly string[]; readonly stdin: string }> {
  return run.calls.map(({ args, stdin }) => ({ args, stdin: stdin.toString() }));
}

/** 给每个用例配上完整的命令当名字：直接写 $args 会被截短，分不清是哪条。 */
export function titled<T extends { readonly args: readonly string[] }>(cases: readonly T[]): ReadonlyArray<T & { readonly title: string }> {
  return cases.map((item) => ({ ...item, title: item.args.join(" ") }));
}

export interface GhStdinFixture {
  readonly tempDir: string;
  /** 把内容用管道或重定向的文件接到入口的标准输入上，跑完一次。 */
  readonly run: (args: readonly string[], input: string | Uint8Array, source: StdinSource) => Promise<EntryRun>;
  /** 标准输入是终端，没人打字。 */
  readonly runOnTerminal: (args: readonly string[]) => Promise<EntryRun>;
  /** 标准输入是一直不关、也没内容的管道；signal 到点时杀掉进程，不留在后台。 */
  readonly runWithOpenStdin: (args: readonly string[], signal: AbortSignal) => Promise<EntryRun>;
  readonly cleanup: () => Promise<void>;
}

/** 告诉假 gh 这一次运行的账记在哪个目录。 */
const CALLS_DIR_ENV = "FAKE_GH_CALLS_DIR";

/** 先记参数再读标准输入：就算读的时候出错，也看得出被调用过。每个参数后面跟一个 NUL。 */
const FAKE_GH_SCRIPT = [
  "#!/usr/bin/env bash",
  `call="$${CALLS_DIR_ENV}/$$"`,
  '{ [ $# -eq 0 ] || printf \'%s\\0\' "$@"; } > "$call.args"',
  'if [ -t 0 ]; then printf tty > "$call.kind"',
  'elif [ -n "${FAKE_GH_SKIP_STDIN:-}" ]; then printf skipped > "$call.kind"',
  'else printf bytes > "$call.kind"; cat > "$call.stdin"; fi',
  "",
].join("\n");

async function readCall(callPath: string): Promise<RealGhCall> {
  const args = (await readFile(`${callPath}.args`, "utf8")).split("\0").slice(0, -1);
  const kind = await readFile(`${callPath}.kind`, "utf8");
  if (kind === "tty") return { args, stdin: "终端" };
  if (kind === "skipped") return { args, stdin: "没读" };
  return { args, stdin: await readFile(`${callPath}.stdin`) };
}

/** 取出这一次运行里假 gh 收到的调用。 */
async function takeCalls(callsDir: string): Promise<readonly RealGhCall[]> {
  const names = (await readdir(callsDir)).filter((name) => name.endsWith(".args"));
  return Promise.all(names.map((name) => readCall(join(callsDir, name.slice(0, -".args".length)))));
}

interface CommandParams {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** 给了就接一个一直不关、也没内容的标准输入；到点时杀掉进程。 */
  readonly openStdinUntil?: AbortSignal;
}

type OneCommand = Omit<CommandParams, "cwd" | "env"> & { readonly env?: Readonly<Record<string, string>> };

interface CommandRunner {
  readonly run: (params: CommandParams) => Promise<{ readonly code: number | null; readonly output: string }>;
  /** 停掉还没退的命令，连同它们起的进程，等都关了才返回。 */
  readonly stopAll: () => Promise<void>;
}

function killProcessGroup(leaderPid: number): void {
  try {
    process.kill(-leaderPid, "SIGKILL");
  } catch (err: unknown) {
    if (getErrorCode(err) !== "ESRCH") throw err;
  }
}

/** 每条命令自成一个进程组：用例超时后它起的进程还在，收尾时整组停掉，不留到删目录的时候还在写。 */
function createCommandRunner(): CommandRunner {
  const running = new Map<ChildProcess, Promise<void>>();
  return {
    run: ({ bin, args, cwd, env, openStdinUntil }) => {
      const child = spawn(bin, args, {
        cwd, env, detached: true, stdio: [openStdinUntil === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        ...(openStdinUntil === undefined ? {} : { signal: openStdinUntil, killSignal: "SIGKILL" }),
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      const closed = new Promise<void>((resolvePromise) => {
        child.on("close", () => {
          running.delete(child);
          resolvePromise();
        });
      });
      running.set(child, closed);
      return new Promise((resolvePromise, rejectPromise) => {
        child.on("error", rejectPromise);
        child.on("close", (code) => {
          resolvePromise({ code, output: Buffer.concat([...stdout, ...stderr]).toString("utf8") });
        });
      });
    },
    stopAll: async () => {
      const left = [...running];
      for (const [child] of left) if (child.pid !== undefined) killProcessGroup(child.pid);
      await Promise.all(left.map(([, closed]) => closed));
    },
  };
}

/**
 * `afterRecordScript` 是假 gh 记完账、退出之前多跑的一段 bash，当前目录是 `tempDir`；
 * 用来让某一次运行停在「记了账、还没收账」。
 */
export async function createGhStdinFixture(options?: { readonly afterRecordScript?: string }): Promise<GhStdinFixture> {
  const base = await createOutboundGhFixture();
  const home = plantOwnerQuoteHome({ tempDir: base.tempDir, homeDir: base.fakeHomeDir });
  const realGh = join(base.tempDir, "real-gh");
  await writeExecutableScript(realGh, `${FAKE_GH_SCRIPT}${options?.afterRecordScript ?? ""}\n`);
  const baseEnv = {
    ...home.env,
    PATH: base.toolBinDir,
    // 入口进程自己也建临时目录：放在这里面，中途被停掉也跟着一起删，也不会被同时在跑的别的测试当成漏删。
    TMPDIR: base.tempDir,
    ORCA_BOARD_REAL_GH: realGh,
    ORCA_BOARD_GITLEAKS_BIN: base.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: base.fakePrivateConfigPath,
  };
  const cwd = base.tempDir;
  const commands = createCommandRunner();
  let closed = false;
  /** 超时的用例收尾后还会接着往下走，不让它再起新的运行。 */
  const requireOpen = (): void => {
    if (closed) throw new Error("夹具已经收尾，不能再起新的运行");
  };

  /** 每次运行记自己的账：别的运行留下的进程写不进来。 */
  const runOnce = async (command: OneCommand): Promise<EntryRun> => {
    requireOpen();
    const callsDir = await mkdtemp(join(base.tempDir, "real-gh-calls-"));
    const res = await commands.run({ ...command, cwd, env: { ...baseEnv, [CALLS_DIR_ENV]: callsDir, ...command.env } });
    return { ...res, calls: await takeCalls(callsDir) };
  };

  return {
    tempDir: base.tempDir,
    run: async (args, input, source) => {
      requireOpen();
      const inputFile = join(await mkdtemp(join(base.tempDir, "stdin-input-")), "input.bin");
      await writeFile(inputFile, input);
      return runOnce({
        bin: join(base.toolBinDir, "bash"),
        args: ["-c", FEED_SCRIPT[source], "feed", inputFile, process.execPath, OUTBOUND_GH_SCRIPT, ...args],
      });
    },
    runOnTerminal: (args) =>
      runOnce({
        bin: "python3",
        args: ["-c", TERMINAL_SCRIPT, process.execPath, OUTBOUND_GH_SCRIPT, ...args],
        // python3 不在隔离的工具目录里，只为找到它才接上本机的 PATH；真 gh 仍是写死的假脚本。
        env: { PATH: [base.toolBinDir, process.env["PATH"] ?? "/usr/bin:/bin"].join(delimiter) },
      }),
    runWithOpenStdin: (args, signal) =>
      runOnce({ bin: process.execPath, args: [OUTBOUND_GH_SCRIPT, ...args], env: SKIP_STDIN_ENV, openStdinUntil: signal }),
    cleanup: async () => {
      closed = true;
      await commands.stopAll();
      await base.cleanup();
    },
  };
}
