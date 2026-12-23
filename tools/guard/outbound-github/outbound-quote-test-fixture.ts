// gh 替身查交办人原话的共用夹具：同一套临时环境，既能经真替身跑（run），也能在测试进程里跑同一个入口函数（check）。
// 对话、仓库、密钥、私人词全是编的；HOME、XDG_* 都指到临时目录，不读本机真实的对话、缓存和配置。
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { findRealGitBinary } from "../../check-git-push.ts";
import { createDefaultDeps, runGhWrapper } from "../../check-outbound-github.ts";
import {
  buildFakeGitHubToken,
  createIsolatedToolBin,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { readGhCalls, writeRecordingGh } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  GIT_ISOLATION_ENV,
  leaksIn,
  plantConversations,
  type GitTool,
  type PlantedConversations,
} from "../owner-quote/owner-quote-public-main-test-fixture.ts";
import { defaultExcludeFileIn } from "../owner-quote/owner-quote-role-test-fixture.ts";
import {
  DECOY_QUOTE,
  QUOTE,
  plantOwnerQuoteHome,
  type OwnerQuoteHome,
} from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { quoteWindows } from "../owner-quote/owner-quote-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT, createOutboundGhFixture } from "./outbound-gh-test-fixture.ts";

type Env = Readonly<Record<string, string | undefined>>;

export const PRIVATE_WORD = "fake-host-alpha-88";

/** 盖在 env 上就变成没有真 git 的机器：夹具的 PATH 里本来就没有 git。 */
export const NO_GIT_ENV: Env = { ORCA_BOARD_REAL_GIT: undefined };

/** 拦截文字里认得出的原因；测试按整份名单比对，内部报错（查不了）不会冒充成查到了原话。 */
const RULE_MARKERS = {
  原话: "处疑似交办人原话",
  密钥: "github-pat",
  私人词: "fake-private-host",
  查不了: "不能查就不发",
} as const;
type Rule = keyof typeof RULE_MARKERS;
const RULES: readonly Rule[] = ["原话", "密钥", "私人词", "查不了"];

interface Outcome {
  readonly exitCode: number | null;
  /** 假的真 gh 这一次收到的调用。 */
  readonly ghCalls: readonly (readonly string[])[];
  /** 拦截说明只写到标准错误；假的真 gh 什么都不印，所以标准输出任何时候都该是空的。 */
  readonly stdout: string;
  readonly saysBlocked: boolean;
  readonly rules: readonly Rule[];
  /** 两路输出里出现的原话片段、密钥、私人词，对话、主目录、配置目录和所在仓库的路径；任何时候都该是空的。 */
  readonly leaks: readonly string[];
}

interface GhRun {
  readonly outcome: Outcome;
  readonly stderr: string;
}

interface CheckRun extends GhRun {
  /** 交给真 gh 的标准输入。 */
  readonly stdinBytes: Buffer | null;
  /** 送去扫密钥、扫私人词的文字；realGitleaks 时不记。 */
  readonly scanned: Readonly<Record<"default" | "private", string>>;
}

/** 拦下：退出码 1，标准错误里说明是哪几条规则，真 gh 一次没调。 */
export function blocked(...rules: readonly Rule[]): Outcome {
  return { exitCode: 1, ghCalls: [], stdout: "", saysBlocked: true, rules, leaks: [] };
}

/** 放行：退出码跟真 gh 一样，真 gh 只被调一次、参数原样。 */
export function passed(args: readonly string[]): Outcome {
  return { exitCode: 0, ghCalls: [[...args]], stdout: "", saysBlocked: false, rules: [], leaks: [] };
}

interface RunOptions {
  readonly cwd?: string;
  readonly env?: Env;
  readonly stdin?: Buffer;
}

export interface QuoteGuard<Home> {
  readonly tempDir: string;
  readonly home: Home;
  readonly git: GitTool;
  readonly excludeFile: string;
  readonly writeText: (name: string, content: string | Buffer) => Promise<string>;
  readonly run: (args: readonly string[], options?: RunOptions) => Promise<GhRun>;
  /** 不起替身进程，真 gh 照样真起；默认不起 gitleaks，只记下送去扫的文字，realGitleaks 为 true 时真扫。 */
  readonly check: (args: readonly string[], options?: RunOptions & { readonly realGitleaks?: true }) => Promise<CheckRun>;
}

const SECRETS = [buildFakeGitHubToken(), PRIVATE_WORD];
const QUOTE_WINDOWS = [...Object.values(QUOTE), ...Object.values(DECOY_QUOTE)].flatMap(quoteWindows);

interface RawRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** 跑一次，连同这一次新增的真 gh 调用一起判。 */
type Judge = (cwd: string, invoke: () => Promise<RawRun>) => Promise<GhRun>;

function createJudge(logPath: string, tempDir: string, secretPaths: readonly string[]): Judge {
  return async (cwd, invoke) => {
    const callsBefore = (await readGhCalls(logPath)).length;
    const { exitCode, stdout, stderr } = await invoke();
    const ghCalls = (await readGhCalls(logPath)).slice(callsBefore);
    const all = `${stderr}\n${stdout}`;
    const paths = [...secretPaths, ...(cwd === tempDir ? [] : [cwd])];
    return {
      stderr,
      outcome: {
        exitCode,
        ghCalls,
        stdout,
        saysBlocked: stderr.includes("已拦下"),
        rules: RULES.filter((rule) => stderr.includes(RULE_MARKERS[rule])),
        leaks: [...[...SECRETS, ...QUOTE_WINDOWS].filter((text) => all.includes(text)), ...leaksIn(all, paths)],
      },
    };
  };
}

async function writeGhBins(tempDir: string, logPath: string): Promise<{ readonly shim: string; readonly realGh: string }> {
  const shim = join(tempDir, "shim-bin", "gh");
  const realGh = join(tempDir, "real-bin", "gh");
  await mkdir(dirname(shim));
  await mkdir(dirname(realGh));
  await writeExecutableScript(
    shim,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  await writeRecordingGh({ path: realGh, logPath });
  return { shim, realGh };
}

function createChecker(params: {
  readonly baseEnv: Env;
  readonly homeDir: string;
  readonly tempDir: string;
  readonly judge: Judge;
}): QuoteGuard<unknown>["check"] {
  return async (args, options = {}) => {
    const cwd = options.cwd ?? params.tempDir;
    const { stdin } = options;
    const scanned = { default: "", private: "" };
    let stdinBytes: Buffer | null = null;
    const deps = createDefaultDeps({ env: { ...params.baseEnv, ...options.env }, homeDir: params.homeDir, cwd, stdinIsTTY: stdin === undefined });
    const run = await params.judge(cwd, async () => {
      let stderr = "";
      const exitCode = await runGhWrapper(
        args,
        {
          ...deps,
          ...(stdin === undefined ? {} : { readStdinBytes: () => Promise.resolve(stdin) }),
          execRealGh: (call) => {
            stdinBytes = call.stdinBytes;
            return deps.execRealGh(call);
          },
          ...(options.realGitleaks === true
            ? {}
            : {
                runGitleaksStdin: ({ input, mode }) => {
                  scanned[mode] += input.toString("utf8");
                  return Promise.resolve({ kind: "clean" });
                },
              }),
        },
        (text) => {
          stderr += text;
        },
      );
      return { exitCode, stdout: "", stderr };
    });
    return { ...run, stdinBytes, scanned };
  };
}

async function openGuard<Home extends { readonly env: Readonly<Record<string, string>>; readonly homeDir: string }>(
  plant: (params: { readonly tempDir: string; readonly homeDir: string }) => Home,
  conversationPaths: (home: Home) => readonly string[],
  extraEnv: (tempDir: string) => Env,
): Promise<QuoteGuard<Home>> {
  const base = await createOutboundGhFixture();
  const { tempDir, gitleaksPath } = base;
  const home = plant({ tempDir, homeDir: base.fakeHomeDir });
  // PATH 里不放 git 和 gitleaks：替身只能用环境变量指定的那一份，去 PATH 里找就会露馅。
  const tools = await createIsolatedToolBin({ dir: join(tempDir, "plain-tool-bin"), hostEnv: process.env });
  const realGitPath = await findRealGitBinary({ env: process.env });
  if (realGitPath === null) throw new Error("测试环境缺少真 git");
  const logPath = join(tempDir, "real-gh-calls.log");
  const bins = await writeGhBins(tempDir, logPath);
  const xdgConfigHome = join(tempDir, "xdg-config");
  const excludeFile = defaultExcludeFileIn(xdgConfigHome);
  const baseEnv: Env = {
    PATH: [dirname(bins.shim), dirname(bins.realGh), tools.binDir].join(delimiter),
    ...home.env,
    XDG_CONFIG_HOME: xdgConfigHome,
    ORCA_BOARD_REAL_GH: bins.realGh,
    ORCA_BOARD_REAL_GIT: realGitPath,
    ORCA_BOARD_GITLEAKS_BIN: gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: base.fakePrivateConfigPath,
    ...extraEnv(tempDir),
  };
  const judge = createJudge(logPath, tempDir, [...conversationPaths(home), home.homeDir, xdgConfigHome]);

  return {
    tempDir,
    home,
    git: { realGitPath, env: { PATH: tools.binDir, HOME: base.fakeHomeDir, ...GIT_ISOLATION_ENV } },
    excludeFile,
    writeText: async (name, content) => {
      const filePath = join(tempDir, name);
      await writeFile(filePath, content);
      return filePath;
    },
    run: async (args, options = {}) => {
      const cwd = options.cwd ?? tempDir;
      let command = { bin: bins.shim, args };
      if (options.stdin !== undefined) {
        // 共用的 spawnCommand 只收字符串；UTF-16 字节先写进文件，再经真的管道喂进去。
        const stdinFile = join(tempDir, "stdin.bin");
        await writeFile(stdinFile, options.stdin);
        command = { bin: join(tools.binDir, "bash"), args: ["-c", 'cat "$0" | "$@"', stdinFile, bins.shim, ...args] };
      }
      return judge(cwd, async () => {
        const { code, stdout, stderr } = await spawnCommand({ ...command, cwd, env: { ...baseEnv, ...options.env } });
        return { exitCode: code, stdout, stderr };
      });
    },
    check: createChecker({ baseEnv, homeDir: base.fakeHomeDir, tempDir, judge }),
  };
}

/**
 * 对话照默认位置摆好（见 owner-quote-shim-test-fixture.ts）的环境。跟平常机器一样有真 git、不设 GIT_CONFIG_GLOBAL 这类
 * 隔离变量；HOME 指着假主目录，git 读不到本机的全局配置。env 里给的盖在上面。
 */
export function openQuoteGuard(env: Env = {}): Promise<QuoteGuard<OwnerQuoteHome>> {
  return openGuard(
    plantOwnerQuoteHome,
    (home) => [...home.conversationFiles.map(dirname), ...home.decoyFiles.map(dirname), ...home.sessionIds, ".jsonl"],
    () => env,
  );
}

/** 对话里有 Q、N 两句（见 owner-quote-public-main-test-fixture.ts）的环境，git 配置隔离，仓库由测试自己造。 */
export function openPublicMainGuard(): Promise<QuoteGuard<PlantedConversations>> {
  return openGuard(
    plantConversations,
    (home) => [dirname(home.conversationFile), home.sessionId, ".jsonl"],
    (tempDir) => ({ ...GIT_ISOLATION_ENV, GIT_CEILING_DIRECTORIES: dirname(tempDir) }),
  );
}

export function utf16le(text: string): Buffer {
  return Buffer.from(text, "utf16le");
}

export function utf16be(text: string): Buffer {
  return utf16le(text).swap16();
}
