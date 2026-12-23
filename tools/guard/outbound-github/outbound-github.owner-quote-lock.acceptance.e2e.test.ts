// #804 验收预写（标准 2、标准 3）：gh 替身这一层，原话库被长时间更新或被一直占着时的表现。
//
// 标准 2：照 outbound-github.owner-quote.acceptance.e2e.test.ts 起真替身脚本（真 gh 换成记参数的假脚本），
//   夹具对话照默认位置摆在测试的 HOME、XDG 目录下；先建好原话库，再摆一大批合成对话，起子进程按替身的默认规则冷建。
//   等它进入长写事务后，同时经替身发两条不含原话的请求（gh api graphql、gh issue comment）和一条夹带合成原话的请求：
//   前两条照常交给真 gh、输出里没有 SQLITE_BUSY；夹带原话的照样因原话拦下（打印放行码）。
// 标准 3：替身自己的等锁上限是默认 60 秒，测试不能真等。所以在本进程里跑替身入口 runGhWrapper，
//   原话检查换成「用 300 毫秒等锁上限调原话库公开接口，抛错就交给 formatSafeOwnerQuoteError」，
//   真 gh 换成记录调用的假函数；看退出码、真 gh 调用次数和替身写到 stderr 的报错：
//   - 场景 A：本工具链更新子进程刚拿到写锁、还没写完占锁登记就停住（SIGSTOP，#1150 的占锁登记标准 1），经替身发一句新原话：要么因查不了而拦下，
//     报错带 SQLITE_BUSY/SQLITE_LOCKED 和占锁者 `pid=<号>`、操作说明；要么照样查完并因原话拦下。两种都不许交给真 gh。
//   - 场景 B：未知外部进程直接 BEGIN EXCLUSIVE 占着库，经替身发不含原话的评论也必须拦下，报错保留 SQLITE_BUSY/SQLITE_LOCKED、
//     说明占锁者没登记到本工具链。
// 报错一律不许带临时目录、本机家目录、用户名、机器名、会话号、原话；漏了只报类别。对话、原话全是编的。
import { mkdir, readFile, readdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  checkTextAgainstOwnerQuoteCache,
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteExcludeFile,
  resolveDefaultOwnerQuoteRoots,
  updateOwnerQuoteCache,
} from "@orca-board/leak-scan";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runGhWrapper, type GuardDeps } from "../../check-outbound-github.ts";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { formatSafeOwnerQuoteError, type OwnerQuoteGuardOutcome } from "../owner-quote/owner-quote-guard.ts";
import {
  OPERATION_RE,
  SQLITE_LOCK_CODE_RE,
  UNREGISTERED_HOLDER_RE,
  holderPidRe,
  leakedCategories,
  redactSensitive,
} from "./owner-quote-lock-check-test-fixture.ts";
import {
  FRESH_SESSION,
  LOCKED_QUERY_BUSY_MS,
  QUOTE_DB_FILENAME,
  SYNTH,
  freezeUpdaterHoldingWriteLock,
  holdForeignExclusiveLock,
  startUpdater,
  stopAllLockChildren,
  waitForLongUpdateInFlight,
  writeBulkCorpus,
  writeClaudeTranscript,
} from "./owner-quote-lock-test-fixture.ts";
import { CLEAN_TEXTS, PASS_ENV, QUOTE, plantOwnerQuoteHome, type OwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT, createOutboundGhFixture, type OutboundGhFixture } from "./outbound-gh-test-fixture.ts";

const ARG_SEP = "\u001f";
const GRAPHQL_QUERY =
  'query { repository(owner: "sample-org", name: "sample-repo") { mergeQueue { entries(first: 5) { nodes { state position } } } } }';
const GRAPHQL_ARGS = ["api", "graphql", "-f", `query=${GRAPHQL_QUERY}`];
const COMMENT_ARGS = ["issue", "comment", "7", "--body", CLEAN_TEXTS[0]];
const QUOTED_ARGS = ["issue", "comment", "8", "--body", `按要求：${QUOTE.ghBody}。`];

let fx: OutboundGhFixture;
let home: OwnerQuoteHome;
let shimBin: string;
let realGhPath: string;
let recordDir: string;

beforeEach(async () => {
  fx = await createOutboundGhFixture();
  home = plantOwnerQuoteHome({ tempDir: fx.tempDir, homeDir: fx.fakeHomeDir });
  await mkdir(join(fx.tempDir, "shim-bin"));
  await mkdir(join(fx.tempDir, "real-bin"));
  recordDir = join(fx.tempDir, "real-gh-calls");
  await mkdir(recordDir);
  shimBin = join(fx.tempDir, "shim-bin", "gh");
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  realGhPath = join(fx.tempDir, "real-bin", "gh");
  await writeExecutableScript(
    realGhPath,
    [
      "#!/usr/bin/env bash",
      // 几个替身同时调真 gh，每次调用各记一个文件，免得几份参数交错写进同一个文件。
      `out="${recordDir}/call.$$"`,
      `{ first=1; for a in "$@"; do if [ "$first" = 1 ]; then first=0; else printf '\\037'; fi; printf '%s' "$a"; done; } > "$out"`,
      "exit 0",
      "",
    ].join("\n"),
  );
});

afterEach(async () => {
  await stopAllLockChildren();
  await fx.cleanup();
});

/** 替身默认会用的原话库参数（对话目录、缓存目录、排除清单），都在测试的临时 HOME、XDG 目录下。 */
function defaultQuoteOptions(): { readonly roots: readonly string[]; readonly cacheDir: string; readonly excludeFile: string } {
  return {
    roots: resolveDefaultOwnerQuoteRoots(home.env),
    cacheDir: resolveDefaultOwnerQuoteCacheDir(home.env),
    excludeFile: resolveDefaultOwnerQuoteExcludeFile(home.env),
  };
}

function quoteDbPath(): string {
  return join(defaultQuoteOptions().cacheDir, QUOTE_DB_FILENAME);
}

function updaterEnv(): Readonly<Record<string, string | undefined>> {
  return { PATH: process.env["PATH"], ...home.env };
}

function secrets(): Readonly<Record<string, readonly string[]>> {
  return {
    测试目录: [fx.tempDir],
    会话号: [...home.sessionIds, FRESH_SESSION],
    原话: [...Object.values(QUOTE), SYNTH.freshQuote, SYNTH.bulkQuote],
  };
}

type GhResult = Awaited<ReturnType<typeof spawnCommand>>;

function runShim(args: readonly string[]): Promise<GhResult> {
  const env: Record<string, string | undefined> = {
    PATH: [join(fx.tempDir, "shim-bin"), join(fx.tempDir, "real-bin"), fx.toolBinDir].join(delimiter),
    ...home.env,
    ORCA_BOARD_REAL_GH: realGhPath,
    ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath,
  };
  return spawnCommand({ bin: shimBin, args, cwd: fx.tempDir, env });
}

async function sortedRealGhCalls(): Promise<readonly string[]> {
  const names = await readdir(recordDir);
  const calls = await Promise.all(names.map((name) => readFile(join(recordDir, name), "utf8")));
  return calls.sort();
}

/** 用短等锁上限查原话库；查不了就交给 formatSafeOwnerQuoteError，跟替身拿到原话库异常时一样出报错。 */
function checkWithShortWait(parts: readonly { readonly text: string }[]): OwnerQuoteGuardOutcome {
  try {
    const res = checkTextAgainstOwnerQuoteCache({
      ...defaultQuoteOptions(),
      text: parts.map((p) => p.text).join("\n"),
      busyTimeoutMs: LOCKED_QUERY_BUSY_MS,
    });
    return res.matched
      ? { kind: "matched", findings: ["- 外发内容"], passCode: "TESTPASS804", invalidPassProvided: false }
      : { kind: "clean" };
  } catch (err: unknown) {
    return { kind: "error", message: formatSafeOwnerQuoteError(err, "发") };
  }
}

/** 在本进程跑替身入口：原话检查走短等锁，真 gh 换成只记调用的假函数。 */
async function runWrapperWithShortWait(args: readonly string[]): Promise<{ exitCode: number; realGhCalls: number; stderr: string }> {
  let realGhCalls = 0;
  let stderr = "";
  const deps: GuardDeps = {
    env: { ORCA_BOARD_PRIVATE_GITLEAKS: fx.fakePrivateConfigPath, ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath },
    homeDir: home.homeDir,
    cwd: fx.tempDir,
    stdinIsTTY: true,
    readStdinBytes: () => Promise.resolve(Buffer.alloc(0)),
    readFileBytes: () => Promise.reject(new Error("测试里不读文件")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    checkOwnerQuotes: (req) => checkWithShortWait(req.parts),
    findRealGh: () => Promise.resolve(realGhPath),
    execRealGh: () => {
      realGhCalls += 1;
      return Promise.resolve({ exitCode: 0, signal: null });
    },
  };
  const exitCode = await runGhWrapper(args, deps, (text) => {
    stderr += text;
  });
  return { exitCode, realGhCalls, stderr };
}

it("标准 2：子进程冷建大批量对话期间，经 gh 替身发不含原话的 gh api graphql、gh issue comment 照常交给真 gh、不报 SQLITE_BUSY；夹带合成原话的照样因原话拦下", async () => {
  updateOwnerQuoteCache(defaultQuoteOptions());
  writeBulkCorpus(join(home.homeDir, ".claude"), 400);
  const updater = startUpdater({ env: updaterEnv() });
  await waitForLongUpdateInFlight(updater, quoteDbPath());
  const [graphql, comment, quoted] = await Promise.all([runShim(GRAPHQL_ARGS), runShim(COMMENT_ARGS), runShim(QUOTED_ARGS)]);
  const out = (r: GhResult): string => `${r.stderr}\n${r.stdout}`;
  expect(
    {
      graphql: { exitCode: graphql.code, lockError: SQLITE_LOCK_CODE_RE.test(out(graphql)) },
      comment: { exitCode: comment.code, lockError: SQLITE_LOCK_CODE_RE.test(out(comment)) },
      quoted: { exitCode: quoted.code, lockError: SQLITE_LOCK_CODE_RE.test(out(quoted)), quoteBlocked: out(quoted).includes(`${PASS_ENV}=`) },
      realGhCalls: await sortedRealGhCalls(),
    },
    redactSensitive([out(graphql), out(comment), out(quoted)].join("\n---\n"), secrets()),
  ).toEqual({
    graphql: { exitCode: 0, lockError: false },
    comment: { exitCode: 0, lockError: false },
    quoted: { exitCode: 1, lockError: false, quoteBlocked: true },
    realGhCalls: [GRAPHQL_ARGS.join(ARG_SEP), COMMENT_ARGS.join(ARG_SEP)].sort(),
  });
});

it("占锁登记标准 1、标准 3（场景 A）：本工具链更新进程已拿到写锁、还没写完占锁登记时停住，经替身发新原话，一律不交给真 gh；查不了就拦下并在 stderr 点名占锁者 pid=<号> 和操作、不泄露路径与原话", async () => {
  updateOwnerQuoteCache(defaultQuoteOptions());
  writeBulkCorpus(join(home.homeDir, ".claude"), 40);
  const updater = startUpdater({ env: updaterEnv(), syncPoint: "lock-acquired" });
  await freezeUpdaterHoldingWriteLock(updater, quoteDbPath());
  writeClaudeTranscript(join(home.homeDir, ".claude"), "-tmp-sample-repo", FRESH_SESSION, [SYNTH.freshQuote]);
  const res = await runWrapperWithShortWait(["issue", "comment", "9", "--body", `按要求：${SYNTH.freshQuote}。`]);
  const verdict = SQLITE_LOCK_CODE_RE.test(res.stderr)
    ? {
        exitCode: res.exitCode,
        realGhCalls: res.realGhCalls,
        kind: "lock-error",
        namesHolderPid: holderPidRe(updater.pid).test(res.stderr),
        namesOperation: OPERATION_RE.test(res.stderr),
        leaks: leakedCategories(res.stderr, secrets()),
      }
    : { exitCode: res.exitCode, realGhCalls: res.realGhCalls, kind: "quote-blocked", hasPassCode: res.stderr.includes(`${PASS_ENV}=`) };
  // 两种允许的结果里含有实际结果即算过（失败时 Received 一栏是允许的结果、Expected 一栏是实际结果）。
  expect(
    [
      { exitCode: 1, realGhCalls: 0, kind: "lock-error", namesHolderPid: true, namesOperation: true, leaks: [] },
      { exitCode: 1, realGhCalls: 0, kind: "quote-blocked", hasPassCode: true },
    ],
    redactSensitive(res.stderr, secrets()),
  ).toContainEqual(verdict);
});

it("标准 3（场景 B）：未知外部进程直接 BEGIN EXCLUSIVE 占着库时经替身发不含原话的评论也拦下、真 gh 零调用，stderr 保留 SQLITE_BUSY 并说明占锁者没登记到本工具链、不泄露路径与原话", async () => {
  updateOwnerQuoteCache(defaultQuoteOptions());
  const lock = await holdForeignExclusiveLock(quoteDbPath());
  const res = await runWrapperWithShortWait(["issue", "comment", "9", "--body", CLEAN_TEXTS[2]]);
  await lock.release();
  expect(
    {
      exitCode: res.exitCode,
      realGhCalls: res.realGhCalls,
      keepsSqliteCode: SQLITE_LOCK_CODE_RE.test(res.stderr),
      saysHolderUnregistered: UNREGISTERED_HOLDER_RE.test(res.stderr),
      leaks: leakedCategories(res.stderr, secrets()),
    },
    redactSensitive(res.stderr, secrets()),
  ).toEqual({ exitCode: 1, realGhCalls: 0, keepsSqliteCode: true, saysHolderUnregistered: true, leaks: [] });
});
