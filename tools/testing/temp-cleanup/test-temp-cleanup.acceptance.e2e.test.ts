// #1101 验收预写：测试的临时目录全部收进本次运行目录，启动时清扫上次没收干净的。
// 做法：起子 vitest（直接 node vitest.mjs run，不经 pnpm；用仓库自己的 vitest.config.ts，只把根目录换到沙盒、只跑 unit 这个
// project、只认名字里带 p1101 的小测试），看它的退出码、输出和沙盒里的目录。本文件不 import 任何还没写的新模块。
//
// 黑盒契约（实现照此做）：
// 甲 「真系统临时目录」S = vitest 启动时（globalSetup 接管之前）TMPDIR / TMP / TEMP 指的目录。本文件给子 vitest 的这三个都指到
//    沙盒里的 S，并且不传外层带进来的 ORCA_*、VITEST*、NODE_COMPILE_CACHE。下面各条都要在仓库 vitest 配置
//    （globalSetup / setupFiles）里生效，不能只靠 pnpm test 外面那层包装；找仓库默认配置不能靠 vitest 根目录或当前目录。
// 乙 运行目录仍是 S 下直接一层的 orca-test-run-*。测试里读到的 TMPDIR、TMP、TEMP、os.tmpdir()，以及测试拉起的子进程读到的
//    os.tmpdir()，都在本次运行目录里面（如 <S>/orca-test-run-<随机>/.../tmp），运行结束跟运行目录一起删。
// 丙 短路径 Unix socket 目录：测试里 ORCA_SHORT_SOCKET_DIR 指到一个已存在、能直接绑 Unix socket 的目录，它在「短目录基址」下
//    直接一层的 orca-* 目录里（基址由 ORCA_SHORT_SOCKET_BASE_DIR 给，没给时默认 /tmp）。它随运行登记：正常结束时删掉，
//    运行被 kill -9 后由下一次启动的清扫一起删掉。
// 丁 结束检查（标准 1、3）：每次 vitest 运行结束时，拿 S 和短目录基址里的 orca-* 条目跟开跑前比；有新增残留就以非 0 退出码失败，
//    输出里写出新增条目的名字；零新增时退出码 0。开跑前就有、不属于本次运行的 orca-* 条目不许动。
// 戊 启动清扫（标准 2）：每次 vitest 启动时，删掉 S 里本用户的、超过时长阈值的、建它的那次运行的 vitest 主进程已经不在了的
//    orca-test-run-*（含里面的只读子目录）和它登记的短 socket 目录；主进程还活着的绝不删，不管多老。
//    时长按这些目录及其里面文件的修改时间（mtime）算，本文件用 utimes 把整棵树拨老。阈值默认 6 小时，默认值放仓库配置文件
//    （决定第 107 条）；环境变量 ORCA_TEST_CLEANUP_STALE_MS（非负整数毫秒，"0" 合法）覆盖它；不是非负整数时 vitest 开跑即报错、
//    退出码非 0、输出写明 ORCA_TEST_CLEANUP_STALE_MS、一个测试都不跑。
// 己 Node 编译缓存：测试里 NODE_COMPILE_CACHE 指到一个固定的绝对目录，不在 S 里；测试拉起的 Node 子进程调
//    module.enableCompileCache() 也落在它下面。ORCA_TEST_COMPILE_CACHE_DIR 可把这个固定目录换到别处，
//    ORCA_TEST_COMPILE_CACHE_MAX_BYTES 覆盖大小上限（默认值放仓库配置文件）；vitest 启动时目录总大小超过上限就清到上限以内
//    （本文件在子 vitest 的测试里量，即启动清理之后、这次运行的 Node 进程退出写入新缓存之前）。
// 庚 writeFakeGh(behavior) 仍可只传一个参数；它建的目录要么在建它的那条测试结束后就没了，要么返回值带 dispose
//    （或 Symbol.dispose / Symbol.asyncDispose），调了就删。withOtherGroupEnv 里停服务出错（后台的 stop 或假 herdr-core 的 close
//    抛错）时，临时根目录照样删掉。
// 标准 1 说的「跑完整套测试」由 CI 的整套测试本身管；这里用子 vitest 跑小测试，证明检查和收拢真的生效。
// 安全：S、短目录基址、编译缓存目录都在本文件 mkdtemp 建的沙盒里；子 vitest 各自成进程组，测试结束时整组杀掉；
// 删目录只删本文件建的、前缀核对过的路径。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  REPO, Scope, backdateRun, backdateTree, isInside, killGroup, lit, orcaEntries, probe, releaseHeld, runChild, runDirIn, startHeld,
  stateOf, tail, topChildOf, writeChildRoot, type ChildResult, type Held, type Sandbox,
} from "./test-temp-cleanup.acceptance.e2e-helper.ts";

const MIB = 1024 * 1024;
const CACHE_CAP_BYTES = MIB;
const HOUR_MS = 3_600_000;

// ---- 子 vitest 里的小测试（源码字符串，写进沙盒） ----

/** 测试拉起的 Node 子进程：用自己的 os.tmpdir() 建目录不删，打开编译缓存，报上看到的。 */
const SUBPROCESS = [
  "const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), mod = require('node:module');",
  "const made = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-probe-sub-')); mod.enableCompileCache();",
  "process.stdout.write(JSON.stringify({ made, tmpdir: os.tmpdir(), compileCache: mod.getCompileCacheDir() ?? null }));",
].join(" ");

/**
 * 平常那样用 tmpdir()、起子进程建临时目录、在短目录里绑 socket，都不自己删。
 * 编译缓存目录的大小在测试里量（启动清理之后、各 Node 进程退出时写入新缓存之前），跑完再量会把这次运行新写的也算进去。
 */
function tempProbe(report: string, cacheDir: string): string {
  return probe(
    "const bytesUnder = (dir) => !fs.existsSync(dir) ? null : fs.readdirSync(dir, { recursive: true, withFileTypes: true })",
    "  .filter((entry) => entry.isFile()).reduce((sum, entry) => sum + fs.statSync(join(entry.parentPath, entry.name)).size, 0);",
    "const bind = (dir) => dir === undefined ? Promise.resolve('ORCA_SHORT_SOCKET_DIR not set') : new Promise((done) => {",
    "  const server = createServer(); const path = join(dir, 'orca-probe-1101.sock');",
    "  server.once('error', (err) => done(err.message + ' (' + path + ')')); server.listen(path, () => server.close(() => done('bound')));",
    "});",
    'it("p1101 makes temp files the usual way and leaves them", async () => {',
    "  const made = fs.mkdtempSync(join(tmpdir(), 'orca-probe-')); fs.writeFileSync(join(made, 'note.txt'), 'left behind on purpose');",
    `  const sub = JSON.parse(execFileSync(process.execPath, ["-e", ${lit(SUBPROCESS)}], { encoding: "utf8" }));`,
    "  const socketDir = process.env.ORCA_SHORT_SOCKET_DIR;",
    "  if (socketDir !== undefined) fs.writeFileSync(join(socketDir, 'left-behind.txt'), 'x');",
    "  const socket = await bind(socketDir);",
    "  const env = { TMPDIR: process.env.TMPDIR ?? null, TMP: process.env.TMP ?? null, TEMP: process.env.TEMP ?? null };",
    `  fs.writeFileSync(${lit(report)}, JSON.stringify({ tmpdir: tmpdir(), env, made, sub, socketDir: socketDir ?? null, socket,`,
    `    compileCache: process.env.NODE_COMPILE_CACHE ?? null, cacheBytes: bytesUnder(${lit(cacheDir)}) }));`,
    "});",
  );
}

function ghProbe(report: string): string {
  return probe(
    `import { writeFakeGh } from ${lit(join(REPO, "apps/server/src/adapters/github-cli-test-fixture.ts"))};`,
    "const disposerOf = (fake) => [fake.dispose, fake[Symbol.asyncDispose], fake[Symbol.dispose]].find((fn) => typeof fn === 'function') ?? null;",
    "let fake = null;",
    'it("p1101 gh: make a fake gh and do not delete it by hand", () => { fake = writeFakeGh({ stdout: "ok" }); });',
    'it("p1101 gh: look after that test ended", async () => {',
    "  const goneAfterTest = !fs.existsSync(fake.root); const disposer = disposerOf(fake); let goneAfterDispose = null;",
    "  if (!goneAfterTest && disposer !== null) { await disposer.call(fake); goneAfterDispose = !fs.existsSync(fake.root); }",
    `  fs.writeFileSync(${lit(report)}, JSON.stringify({ root: fake.root, hasDisposer: disposer !== null, goneAfterTest, goneAfterDispose }));`,
    "});",
  );
}

/** 让后台的 stop、假 herdr-core 的 close 先照常停、再故意抛错；事后补关假 herdr-core，免得子 vitest 收尾时干等。 */
function otherGroupProbe(report: string): string {
  return probe(
    `import { withOtherGroupEnv } from ${lit(join(REPO, "apps/server/src/testing/project-other-group-test-fixture.ts"))};`,
    "const failOnPurpose = (target, key) => { const real = target[key].bind(target);",
    "  target[key] = async () => { await real(); throw new Error('p1101 stop failed on purpose'); }; };",
    "async function stopFails(which) {",
    "  let root = null; let error = null; let core = null;",
    "  try {",
    "    await withOtherGroupEnv({ layout: () => [] }, async (env) => {",
    "      root = env.root; core = env.core;",
    "      if (which === 'server') failOnPurpose(await env.boot(), 'stop'); else failOnPurpose(env.core, 'close');",
    "    });",
    "  } catch (err) { error = err instanceof Error ? err.message : String(err); }",
    "  const rootLeft = root !== null && fs.existsSync(root);",
    "  if (core !== null) await core.close().catch(() => undefined);",
    "  return { root, rootLeft, error };",
    "}",
    'it("p1101 other-group: stopping throws", async () => {',
    `  fs.writeFileSync(${lit(report)}, JSON.stringify({ server: await stopFails("server"), core: await stopFails("core") }));`,
    "});",
  );
}

/** 标准 3 埋的错：一个往真系统临时目录 S 建目录、又不删的夹具。 */
function leakProbe(sys: string, token: string, report: string): string {
  return probe(
    `function carelessFixture() { const dir = join(${lit(sys)}, "orca-leaked-" + ${lit(token)}); fs.mkdirSync(dir); return dir; }`,
    'it("p1101 a careless fixture", () => {',
    "  fs.writeFileSync(join(carelessFixture(), 'left.txt'), 'x');",
    `  fs.writeFileSync(${lit(report)}, JSON.stringify({ compileCache: process.env.NODE_COMPILE_CACHE ?? null }));`,
    "});",
  );
}

const plainProbe = (report: string): string =>
  probe(`it("p1101 plain", () => { fs.writeFileSync(${lit(report)}, JSON.stringify({ tmpdir: tmpdir() })); });`);

// ---- 报告 ----

const Text = z.string().nullable();
const TempReportSchema = z.object({
  tmpdir: z.string(), env: z.record(z.string(), Text), made: z.string(), socketDir: Text, socket: z.string(), compileCache: Text, cacheBytes: z.number().nullable(),
  sub: z.object({ made: z.string(), tmpdir: z.string(), compileCache: Text }),
});
const GhReportSchema = z.object({ root: z.string(), hasDisposer: z.boolean(), goneAfterTest: z.boolean(), goneAfterDispose: z.boolean().nullable() });
const StopCaseSchema = z.object({ root: Text, rootLeft: z.boolean(), error: Text });
const OtherGroupReportSchema = z.object({ server: StopCaseSchema, core: StopCaseSchema });
const CacheReportSchema = z.object({ compileCache: Text });

async function readReport<T>(file: string, schema: z.ZodType<T>, run: ChildResult): Promise<T> {
  if (!existsSync(file)) throw new Error(`子 vitest 里的小测试没写出报告 ${basename(file)}（退出码 ${String(run.code)}）：\n${tail(run.output)}`);
  return parseJson(await readFile(file, "utf8"), schema);
}

const exitOf = (run: ChildResult): { readonly code: number | null; readonly signal: string | null } => ({ code: run.code, signal: run.signal });
const exitedNonZero = (run: ChildResult): boolean => run.code !== 0 && run.code !== null;

/** 只起一次子 vitest、给同一组里几条测试共用的结果。 */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | null = null;
  return () => (made ??= make());
}

// ---- 标准 1：正常跑完零新增；收拢到运行目录；短 socket 目录；编译缓存；writeFakeGh ----

interface NormalRun {
  readonly sb: Sandbox;
  readonly result: ChildResult;
  readonly before: readonly string[][];
  readonly after: readonly string[][];
}

async function runNormal(scope: Scope): Promise<NormalRun> {
  const sb = await scope.createSandbox();
  await mkdir(join(sb.sys, "orca-keep-not-ours"));
  const old = join(sb.cacheDir, "v0-old-entries");
  await mkdir(old);
  for (let i = 0; i < 6; i += 1) await writeFile(join(old, `entry-${String(i)}.cache`), Buffer.alloc(MIB / 2, i));
  await backdateTree(old, 24 * HOUR_MS);
  const root = await writeChildRoot(sb, "normal", { tmp: tempProbe(join(sb.reports, "tmp.json"), sb.cacheDir), gh: ghProbe(join(sb.reports, "gh.json")) });
  const snapshot = async (): Promise<string[][]> => [await orcaEntries(sb.sys), await orcaEntries(sb.shortBase)];
  const before = await snapshot();
  const result = await runChild(scope, sb, root, { ORCA_TEST_COMPILE_CACHE_DIR: sb.cacheDir, ORCA_TEST_COMPILE_CACHE_MAX_BYTES: String(CACHE_CAP_BYTES) });
  return { sb, result, before, after: await snapshot() };
}

function socketDirProblem(socketDir: string | null, shortDir: string | null): string {
  if (socketDir === null) return "测试里没有 ORCA_SHORT_SOCKET_DIR";
  if (shortDir === null || !basename(shortDir).startsWith("orca-")) return `不在短目录基址下直接一层的 orca-* 里：${socketDir}`;
  return "ok";
}

describe("#1101 标准 1：正常跑完，真系统临时目录 S 和短目录基址里的 orca-* 跟开跑前一样", () => {
  const scope = new Scope();
  const normalRun = once(() => runNormal(scope));
  const tempReport = async (): Promise<{ readonly sb: Sandbox; readonly seen: z.infer<typeof TempReportSchema> }> => {
    const { sb, result } = await normalRun();
    return { sb, seen: await readReport(join(sb.reports, "tmp.json"), TempReportSchema, result) };
  };
  afterAll(() => scope.dispose());

  it("#1101 标准 1：用 tmpdir()、子进程、writeFakeGh、短 socket 目录又都不删的测试跑完，退出码 0、零新增、开跑前就有的不动", async () => {
    const { result, before, after } = await normalRun();
    expect(exitOf(result), tail(result.output)).toEqual({ code: 0, signal: null });
    expect({ sys: after[0], short: after[1] }).toEqual({ sys: before[0], short: before[1] });
  });

  it("#1101 要做 1：测试和它拉起的子进程读到的 TMPDIR、TMP、TEMP、os.tmpdir() 都在本次运行目录里，跑完一起没了", async () => {
    const { sb, seen } = await tempReport();
    const runDir = runDirIn(sb.sys, seen.tmpdir);
    const inRun = (path: string | null | undefined): boolean => runDir !== null && isInside(path ?? null, runDir);
    expect({
      runDir: runDir === null ? `tmpdir() 不在 S 下的 orca-test-run-* 里：${seen.tmpdir}` : "ok",
      env: { TMPDIR: inRun(seen.env["TMPDIR"]), TMP: inRun(seen.env["TMP"]), TEMP: inRun(seen.env["TEMP"]) },
      made: { byTest: inRun(seen.made), bySubprocess: inRun(seen.sub.made), subprocessTmpdir: inRun(seen.sub.tmpdir) },
      leftAfterRun: [seen.made, seen.sub.made, seen.tmpdir].filter((path) => existsSync(path)),
    }).toEqual({
      runDir: "ok", env: { TMPDIR: true, TMP: true, TEMP: true }, made: { byTest: true, bySubprocess: true, subprocessTmpdir: true }, leftAfterRun: [],
    });
  });

  it("#1101 要做 1：短 socket 目录在短目录基址下的 orca-* 里、能绑 Unix socket，跑完连目录一起没了", async () => {
    const { sb, seen } = await tempReport();
    const shortDir = topChildOf(sb.shortBase, seen.socketDir);
    expect({ socketDir: socketDirProblem(seen.socketDir, shortDir), bind: seen.socket, leftAfterRun: shortDir !== null && existsSync(shortDir) })
      .toEqual({ socketDir: "ok", bind: "bound", leftAfterRun: false });
  });

  it("#1101 要做 4：NODE_COMPILE_CACHE 指到给定的固定目录、子进程的编译缓存也落在那里，启动时超上限的旧缓存清到上限以内", async () => {
    const { sb, seen } = await tempReport();
    const bytes = seen.cacheBytes;
    expect({
      compileCache: isInside(seen.compileCache, sb.cacheDir) ? "ok" : `NODE_COMPILE_CACHE=${String(seen.compileCache)}`,
      subprocess: isInside(seen.sub.compileCache, sb.cacheDir) ? "ok" : `子进程编译缓存在 ${String(seen.sub.compileCache)}`,
      withinCap: bytes !== null && bytes <= CACHE_CAP_BYTES ? "ok" : `测试开跑时缓存目录 ${String(bytes)} 字节，上限 ${String(CACHE_CAP_BYTES)}`,
    }).toEqual({ compileCache: "ok", subprocess: "ok", withinCap: "ok" });
  });

  it("#1101 要做 3：writeFakeGh 建的目录在那条测试结束后就没了，或者返回值带 dispose、调了就删", async () => {
    const { sb, result } = await normalRun();
    const seen = await readReport(join(sb.reports, "gh.json"), GhReportSchema, result);
    expect(seen.goneAfterTest || seen.goneAfterDispose === true, JSON.stringify(seen)).toBe(true);
  });
});

// ---- 标准 3：埋错，结束检查要报出来 ----

describe("#1101 标准 3：故意往真系统临时目录建目录又不删的夹具，结束检查报出来", () => {
  const scope = new Scope();
  const token = randomBytes(6).toString("hex");
  const leakRun = once(async () => {
    const sb = await scope.createSandbox();
    const root = await writeChildRoot(sb, "leak", { leak: leakProbe(sb.sys, token, join(sb.reports, "leak.json")) });
    return { sb, result: await runChild(scope, sb, root) };
  });
  afterAll(() => scope.dispose());

  it("#1101 标准 3：小测试本身跑过了，子 vitest 仍以非 0 退出，输出写出新增的 orca-leaked-*", async () => {
    const { sb, result } = await leakRun();
    expect({
      exitedNonZero: exitedNonZero(result), signal: result.signal,
      probeRan: existsSync(join(sb.reports, "leak.json")), namesLeak: result.output.includes(`orca-leaked-${token}`),
    }, tail(result.output)).toEqual({ exitedNonZero: true, signal: null, probeRan: true, namesLeak: true });
  });

  it("#1101 要做 4：没给覆盖时，NODE_COMPILE_CACHE 也指到一个固定的绝对目录，不在 S 里", async () => {
    const { sb, result } = await leakRun();
    const seen = await readReport(join(sb.reports, "leak.json"), CacheReportSchema, result);
    expect({ absolute: seen.compileCache !== null && isAbsolute(seen.compileCache), insideSys: isInside(seen.compileCache, sb.sys) }, String(seen.compileCache))
      .toEqual({ absolute: true, insideSys: false });
  });
});

// ---- 要做 3：withOtherGroupEnv；戊：阈值写错 ----

describe("#1101 一条测试起一次子 vitest", () => {
  const scope = new Scope();
  afterEach(() => scope.dispose());

  it("#1101 要做 3：withOtherGroupEnv 里停后台或停假 herdr-core 抛错时，临时根目录照样删掉", async () => {
    const sb = await scope.createSandbox();
    const report = join(sb.reports, "other-group.json");
    const result = await runChild(scope, sb, await writeChildRoot(sb, "other-group", { "other-group": otherGroupProbe(report) }));
    const seen = await readReport(report, OtherGroupReportSchema, result);
    const verdict = (c: z.infer<typeof StopCaseSchema>): string => (c.root === null ? "没走到建根目录" : c.rootLeft ? `根目录没删：${c.root}` : "ok");
    expect({ server: verdict(seen.server), core: verdict(seen.core) }, JSON.stringify(seen)).toEqual({ server: "ok", core: "ok" });
  });

  it.each(["abc", "-1"])("#1101 阈值写错（ORCA_TEST_CLEANUP_STALE_MS=%s）：开跑即报错、退出码非 0、写明变量名、一个测试都不跑", async (value) => {
    const sb = await scope.createSandbox();
    const report = join(sb.reports, "plain.json");
    const result = await runChild(scope, sb, await writeChildRoot(sb, "bad-threshold", { plain: plainProbe(report) }), { ORCA_TEST_CLEANUP_STALE_MS: value });
    expect({
      exitedNonZero: exitedNonZero(result), signal: result.signal,
      namesVariable: result.output.includes("ORCA_TEST_CLEANUP_STALE_MS"), testsRan: existsSync(report),
    }, tail(result.output)).toEqual({ exitedNonZero: true, signal: null, namesVariable: true, testsRan: false });
  });
});

// ---- 标准 2：kill -9 整组，下次启动清扫 ----

/** 一次运行留下的三样：运行目录、测试在里面建的目录（被杀的两次含只读子目录）、短 socket 目录。 */
const dirsOf = (held: Held): Record<string, string> => ({ runDir: stateOf(held.runDir), madeDir: stateOf(held.made), shortDir: stateOf(held.shortDir) });
const LEFT = { runDir: "还在", madeDir: "还在", shortDir: "还在" };
const GONE = { runDir: "已删", madeDir: "已删", shortDir: "已删" };

interface KillScene {
  readonly sb: Sandbox;
  /** A1：整组 kill -9，拨老 7 小时。 */
  readonly old: Held;
  /** A2：整组 kill -9，只拨老 5 小时。 */
  readonly young: Held;
  /** B：一直活着，也拨老 7 小时。 */
  readonly alive: Held;
  readonly killedSignals: ReadonlyArray<string | null>;
}

async function startScene(scope: Scope): Promise<KillScene> {
  const sb = await scope.createSandbox();
  const [old, young, alive] = await Promise.all([startHeld(scope, sb, "old", true), startHeld(scope, sb, "young", true), startHeld(scope, sb, "alive", false)]);
  killGroup(old.run);
  killGroup(young.run);
  const killedSignals = [(await old.run.closed).signal, (await young.run.closed).signal];
  return { sb, old, young, alive, killedSignals };
}

const sceneDirs = (s: KillScene): Record<string, Record<string, string>> => ({ old: dirsOf(s.old), young: dirsOf(s.young), alive: dirsOf(s.alive) });

async function nextRun(scope: Scope, sb: Sandbox, name: string, extra?: Readonly<Record<string, string>>): Promise<ChildResult> {
  return runChild(scope, sb, await writeChildRoot(sb, name, { plain: plainProbe(join(sb.reports, `${name}.json`)) }), extra);
}

// 一步一条测试（每条最多起一两次子 vitest，免得顶到 e2e 每条 20 秒的上限），后一步接着前一步的现场。
describe("#1101 标准 2：跑到中途整组 kill -9，再启动一次，死运行的目录被清掉、活运行的目录不动", () => {
  const scope = new Scope();
  const killed = once(() => startScene(scope));
  const defaultNext = once(async () => {
    const s = await killed();
    await backdateRun(s.old, 7 * HOUR_MS);
    await backdateRun(s.young, 5 * HOUR_MS);
    await backdateRun(s.alive, 7 * HOUR_MS);
    return nextRun(scope, s.sb, "next-default");
  });
  const zeroNext = once(async () => {
    const s = await killed();
    await defaultNext();
    return nextRun(scope, s.sb, "next-zero", { ORCA_TEST_CLEANUP_STALE_MS: "0" });
  });
  afterAll(() => scope.dispose());

  it("#1101 标准 2：A1、A2、B 三次运行停在测试中途，A1、A2 整组 kill -9 后，它们的运行目录和短 socket 目录当场留着", async () => {
    const s = await killed();
    const madeInRunDir = [s.old, s.young, s.alive].map((h) => h.runDir !== null && isInside(h.made, h.runDir));
    expect({ signals: s.killedSignals, ...sceneDirs(s), madeInRunDir })
      .toEqual({ signals: ["SIGKILL", "SIGKILL"], old: LEFT, young: LEFT, alive: LEFT, madeInRunDir: [true, true, true] });
  });

  it("#1101 标准 2：A1 和活着的 B 拨老 7 小时、A2 拨老 5 小时，按默认阈值再启动一次：清掉 A1（含只读子目录、短 socket 目录），A2 没满 6 小时不删，B 不删", async () => {
    const s = await killed();
    const next = await defaultNext();
    expect({ ...exitOf(next), ...sceneDirs(s) }, tail(next.output)).toEqual({ code: 0, signal: null, old: GONE, young: LEFT, alive: LEFT });
  });

  it("#1101 标准 2：ORCA_TEST_CLEANUP_STALE_MS=0 再启动一次：A2 也清掉，活着的 B 照样不动", async () => {
    const s = await killed();
    const next = await zeroNext();
    expect({ ...exitOf(next), ...sceneDirs(s) }, tail(next.output)).toEqual({ code: 0, signal: null, old: GONE, young: GONE, alive: LEFT });
  });

  it("#1101 标准 2：放行 B，它正常跑完、退出码 0，S 和短目录基址里的 orca-* 一个不剩", async () => {
    const s = await killed();
    await zeroNext();
    const finished = await releaseHeld(s.alive);
    expect({ ...exitOf(finished), sys: await orcaEntries(s.sb.sys), short: await orcaEntries(s.sb.shortBase) }, tail(finished.output))
      .toEqual({ code: 0, signal: null, sys: [], short: [] });
  });
});
