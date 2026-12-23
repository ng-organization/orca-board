// gh 替身查交办人原话的共用夹具：同一套临时环境，既能经真替身跑（run），也能在测试进程里直接调检查函数（check）。
// 对话、仓库、密钥、私人词全是编的；HOME、XDG_* 都指到临时目录，不读本机真实的对话、缓存和配置。
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { findRealGitBinary } from "../../check-git-push.ts";
import { checkGhInvocation, createDefaultDeps } from "../../check-outbound-github.ts";
import {
  buildFakeGitHubToken,
  createIsolatedToolBin,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { readGhCalls, writeRecordingGh } from "../../testing/fixtures/guard-workspace.ts";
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

/**
 * 盖在 env 上就变成没有真 git 的机器：夹具的 PATH 里本来就没有 git，再去掉指定的真 git、git 配置隔离和 XDG_CONFIG_HOME
 * （排除清单退回 $HOME/.config）。
 */
export const NO_GIT_ENV: Env = {
  ORCA_BOARD_REAL_GIT: undefined,
  GIT_CONFIG_GLOBAL: undefined,
  GIT_CONFIG_NOSYSTEM: undefined,
  GIT_CEILING_DIRECTORIES: undefined,
  XDG_CONFIG_HOME: undefined,
};

/** 拦截文字里认得出的原因；测试按整份名单比对，内部报错（查不了）不会冒充成查到了原话。 */
const RULE_MARKERS = {
  原话: "处疑似交办人原话",
  密钥: "github-pat",
  私人词: "fake-private-host",
  查不了: "不能查就不发",
} as const;
type Rule = keyof typeof RULE_MARKERS;
const RULES: readonly Rule[] = ["原话", "密钥", "私人词", "查不了"];

interface Verdict {
  readonly rules: readonly Rule[];
  /** 输出里出现的原话片段、密钥、私人词、对话和清单路径、所在仓库路径；任何时候都该是空的。 */
  readonly leaks: readonly string[];
}

export interface ShimRun {
  readonly outcome: Verdict & { readonly exitCode: number | null; readonly ghCalls: readonly (readonly string[])[] };
  readonly output: string;
}

export interface CheckRun {
  readonly outcome: Verdict & { readonly action: "allow" | "deny" };
  readonly output: string;
  readonly stdinBytes: Buffer | null;
  /** 送去扫密钥、扫私人词的文字；realGitleaks 时不记。 */
  readonly scanned: Readonly<Record<"default" | "private", string>>;
}

/** 经替身拦下：退出码 1，真 gh 一次没调。 */
export function shimBlocked(...rules: readonly Rule[]): ShimRun["outcome"] {
  return { exitCode: 1, ghCalls: [], rules, leaks: [] };
}

/** 经替身放行：退出码跟真 gh 一样，真 gh 只被调一次、参数原样。 */
export function shimPassed(args: readonly string[]): ShimRun["outcome"] {
  return { exitCode: 0, ghCalls: [[...args]], rules: [], leaks: [] };
}

export function denied(...rules: readonly Rule[]): CheckRun["outcome"] {
  return { action: "deny", rules, leaks: [] };
}

export const ALLOWED: CheckRun["outcome"] = { action: "allow", rules: [], leaks: [] };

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
  readonly run: (args: readonly string[], options?: RunOptions) => Promise<ShimRun>;
  /** 默认不起 gitleaks，只记下送去扫的文字；realGitleaks 为 true 时真扫。 */
  readonly check: (args: readonly string[], options?: RunOptions & { readonly realGitleaks?: true }) => Promise<CheckRun>;
}

const SECRETS = [buildFakeGitHubToken(), PRIVATE_WORD];
const QUOTE_WINDOWS = [...Object.values(QUOTE), ...Object.values(DECOY_QUOTE)].flatMap(quoteWindows);

function judge(output: string, paths: readonly string[]): Verdict {
  return {
    rules: RULES.filter((rule) => output.includes(RULE_MARKERS[rule])),
    leaks: [...[...SECRETS, ...QUOTE_WINDOWS].filter((text) => output.includes(text)), ...leaksIn(output, paths)],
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

/** 在测试进程里直接调检查函数；默认不起 gitleaks。 */
function createChecker(params: {
  readonly baseEnv: Env;
  readonly homeDir: string;
  readonly tempDir: string;
  readonly judgeIn: (output: string, cwd: string) => Verdict;
}): QuoteGuard<unknown>["check"] {
  return async (args, options = {}) => {
    const cwd = options.cwd ?? params.tempDir;
    const { stdin } = options;
    const scanned = { default: "", private: "" };
    const deps = createDefaultDeps({ env: { ...params.baseEnv, ...options.env }, homeDir: params.homeDir, cwd, stdinIsTTY: stdin === undefined });
    const res = await checkGhInvocation(args, {
      ...deps,
      ...(stdin === undefined ? {} : { readStdinBytes: () => Promise.resolve(stdin) }),
      ...(options.realGitleaks === true
        ? {}
        : {
            runGitleaksStdin: ({ input, mode }) => {
              scanned[mode] += input.toString("utf8");
              return Promise.resolve({ kind: "clean" });
            },
          }),
    });
    const output = res.action === "deny" ? res.reason : "";
    const stdinBytes = res.action === "allow" ? res.stdinBytes : null;
    return { outcome: { action: res.action, ...params.judgeIn(output, cwd) }, output, stdinBytes, scanned };
  };
}

async function openGuard<Home extends { readonly env: Readonly<Record<string, string>> }>(
  plant: (params: { readonly tempDir: string; readonly homeDir: string }) => Home,
  conversationPaths: (home: Home) => readonly string[],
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
    ...GIT_ISOLATION_ENV,
    GIT_CEILING_DIRECTORIES: dirname(tempDir),
    ORCA_BOARD_REAL_GH: bins.realGh,
    ORCA_BOARD_REAL_GIT: realGitPath,
    ORCA_BOARD_GITLEAKS_BIN: gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: base.fakePrivateConfigPath,
  };
  const judgeIn = (output: string, cwd: string): Verdict =>
    judge(output, [...conversationPaths(home), excludeFile, ...(cwd === tempDir ? [] : [cwd])]);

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
      const callsBefore = (await readGhCalls(logPath)).length;
      let command = { bin: bins.shim, args };
      if (options.stdin !== undefined) {
        // 共用的 spawnCommand 只收字符串；UTF-16 字节先写进文件，再经真的管道喂进去。
        const stdinFile = join(tempDir, "stdin.bin");
        await writeFile(stdinFile, options.stdin);
        command = { bin: join(tools.binDir, "bash"), args: ["-c", 'cat "$0" | "$@"', stdinFile, bins.shim, ...args] };
      }
      const res = await spawnCommand({ ...command, cwd, env: { ...baseEnv, ...options.env } });
      const output = `${res.stderr}\n${res.stdout}`;
      const ghCalls = (await readGhCalls(logPath)).slice(callsBefore);
      return { outcome: { exitCode: res.code, ghCalls, ...judgeIn(output, cwd) }, output };
    },
    check: createChecker({ baseEnv, homeDir: base.fakeHomeDir, tempDir, judgeIn }),
  };
}

/** 对话照默认位置摆好（见 owner-quote-shim-test-fixture.ts）的环境。 */
export function openQuoteGuard(): Promise<QuoteGuard<OwnerQuoteHome>> {
  return openGuard(plantOwnerQuoteHome, (home) => [
    ...home.conversationFiles.map(dirname),
    ...home.decoyFiles.map(dirname),
    ...home.sessionIds,
    ".jsonl",
  ]);
}

/** 对话里有 Q、N 两句（见 owner-quote-public-main-test-fixture.ts）的环境，仓库由测试自己造。 */
export function openPublicMainGuard(): Promise<QuoteGuard<PlantedConversations>> {
  return openGuard(plantConversations, (home) => [dirname(home.conversationFile), home.sessionId, ".jsonl"]);
}

export function utf16le(text: string): Buffer {
  return Buffer.from(text, "utf16le");
}

export function utf16be(text: string): Buffer {
  return utf16le(text).swap16();
}
