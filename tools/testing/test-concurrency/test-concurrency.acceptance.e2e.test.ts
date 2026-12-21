// #1067 验收测试（e2e 项目）：本机测试并发要有上限，几组同时跑别叠成几十个进程。
// 只测外部行为：每一套都经仓库真实入口 `pnpm test` 起（沙箱和小测试见同目录 test-concurrency.acceptance.e2e-helper.ts），
// 只看文件、进程、输出和退出码，不导入实现模块。
//
// 本文件钉住的外部约定：
// - 仓库默认配置：tools/testing/test-concurrency/test-concurrency.toml（tools/testing/ 根下不准放散文件，所以放进本功能目录）。
//   顶层两个键：
//     max_workers_per_run     本机单次 `pnpm test` 最多同时开几个测试工作进程（即 vitest 的 maxWorkers）；
//     max_workers_per_device  同一台设备上所有本机测试运行合计最多同时占几个工作进程名额。
//   合法值：正整数（≥ 1），或 "N%" 字符串（N 为 1–100 的整数，按本机逻辑核数 os.availableParallelism() 折算，
//   取整方式不限、至少 1）。仓库默认的 max_workers_per_run 必须写成小于 100% 的百分比（取核数的一部分，不写死个数）。
// - 本机覆盖：resolveRuntimePaths({ env }).configDir 下的 test-concurrency.toml（设了 ORCA_HOME 时即
//   <ORCA_HOME>/config/test-concurrency.toml），键同上、每个都可省，省了用仓库默认。
// - 读时检查：值不合法（0、负数、超出 1–100% 的百分比、既不是数也不是百分比的字符串等），`pnpm test` 一个测试都不跑、
//   退出码非 0，输出写明出错的键名和配置文件名 test-concurrency.toml。
// - 跨进程名额：状态放在 resolveRuntimePaths({ env }).stateDir 下（设了 ORCA_HOME 时即 <ORCA_HOME>/state/ 下，布局随实现）。
//   本机每次运行开跑前按自己的单次上限占名额，剩下的不够就排队；排队期间在 stdout 或 stderr 打出写明「在等谁」的提示：
//   当前占着名额的每一套运行的进程号（那套 `pnpm test` 进程或它的任一子孙进程都算）；占着的运行结束后自动拿到名额接着跑。
// - CI：按真实 CI 运行变量认（GitHub Actions 看 GITHUB_RUN_ID；其他平台如 GITLAB_CI、BUILDKITE、CIRCLECI、TF_BUILD、
//   JENKINS_URL）。`pnpm test` 在本机也会注入 CI=true、GITHUB_ACTIONS=true，光有这两个不算 CI。CI 里两个上限都不生效：
//   不占名额、不排队，vitest 工作进程数照旧用满机器。
// - 本文件起的子运行都带测试运行器给子进程自动加的隔离标记，上限和名额照样要生效。
//
// 对应关系：标准 1 → 三组「标准 1」用例（默认取核数比例、本机覆盖可调、写错就停）；标准 2 = 验收第 1 条，同时担验收第 3 条
// （埋错：去掉名额检查，第三套不排队、不打出在等谁、同时跑的超过总名额，本条必红）；标准 3 = 验收第 2 条。
// 子运行的上限都设得很小（单次 1–2、同设备 1–4），小测试只写标记文件，整份测试轻量。
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { afterEach, expect, it } from "vitest";
import {
  CONFIG_FILE_NAME,
  DEFAULT_CONFIG_FILE,
  addProbes,
  createWorkspace,
  disposeWorkspace,
  maxOverlap,
  namesAnyPid,
  processTree,
  readMarks,
  readRunLimits,
  release,
  startSuite,
  writeOverride,
  type Suite,
  type Workspace,
} from "./test-concurrency.acceptance.e2e-helper.ts";

const WAIT_MS = 15_000;
/** 取核数一部分的百分比：1%–99%。 */
const FRACTION_RE = /^(?:[1-9]|[1-9][0-9])%$/u;
/** 任一合法值：正整数，或 1%–100%。 */
const SETTING_RE = /^(?:[1-9][0-9]*|(?:[1-9]|[1-9][0-9]|100)%)$/u;

let current: Workspace | undefined;

afterEach(async () => {
  const work = current;
  current = undefined;
  if (work !== undefined) await disposeWorkspace(work);
});

async function freshWorkspace(): Promise<Workspace> {
  current = await createWorkspace();
  return current;
}

async function waitFor(message: string, check: () => boolean): Promise<void> {
  await expect.poll(check, { timeout: WAIT_MS, interval: 50, message }).toBe(true);
}

function anyExited(...suites: readonly Suite[]): boolean {
  return suites.some((suite) => suite.exitCode() !== undefined);
}

function outputs(...suites: readonly Suite[]): string {
  return suites.map((suite) => `--- 第 ${suite.name} 套 ---\n${suite.output()}`).join("\n");
}

/** 名额占满时这一套要排队：小测试不开跑、进程还在、输出点名每一个占着名额的运行（任一进程号）。 */
async function expectQueued(work: Workspace, queued: Suite, holders: readonly ReadonlySet<number>[]): Promise<void> {
  const namesAllHolders = (): boolean => holders.every((pids) => namesAnyPid(queued.output(), pids));
  await waitFor(`第 ${queued.name} 套打出在等谁，或者它的小测试已经开跑`, () =>
    namesAllHolders() || readMarks(work, "started", queued.name).length > 0 || anyExited(queued));
  expect(readMarks(work, "started", queued.name), `名额占满时第 ${queued.name} 套不该开跑\n${outputs(queued)}`).toEqual([]);
  expect(queued.exitCode(), outputs(queued)).toBeUndefined();
  expect(namesAllHolders(), `第 ${queued.name} 套要打出占着名额的每一套的进程号\n${outputs(queued)}`).toBe(true);
}

/** 仓库默认配置里某个顶层键的值（整数或字符串原样返回）；文件或键缺了返回「<缺失>」。 */
function readDefaultSetting(key: string): string {
  if (!existsSync(DEFAULT_CONFIG_FILE)) return "<缺失>";
  const line = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(?:"([^"\\n]*)"|'([^'\\n]*)'|([0-9]+))[ \\t]*(?:#.*)?$`, "mu");
  const match = line.exec(readFileSync(DEFAULT_CONFIG_FILE, "utf8"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "<缺失>";
}

/** 一个合法值在本机折算出的工作进程数（百分比按向下、四舍五入、向上三种取整都算对，至少 1、至多核数）。 */
function countsFor(value: string, cores: number): readonly number[] {
  const percent = /^([0-9]+)%$/u.exec(value)?.[1];
  if (percent === undefined) return [Number(value)];
  const exact = (Number(percent) / 100) * cores;
  return [...new Set([Math.floor(exact), Math.round(exact), Math.ceil(exact)].map((n) => Math.min(cores, Math.max(1, n))))];
}

it("标准 1：没有本机覆盖时，单次运行的工作进程上限按仓库默认配置里的核数比例算（默认值放仓库，不在代码里写死）", async () => {
  const perRun = readDefaultSetting("max_workers_per_run");
  expect(perRun, `仓库默认配置要用小于 100% 的百分比写 max_workers_per_run（取核数的一部分）`).toMatch(FRACTION_RE);
  expect(readDefaultSetting("max_workers_per_device"), "仓库默认配置要写合法的 max_workers_per_device").toMatch(SETTING_RE);
  const work = await freshWorkspace();
  await addProbes(work, "a", 1, { kind: "none" });
  const suite = startSuite(work, "a", work.localEnv);
  expect(await suite.exited, suite.output()).toBe(0);
  const limits = readRunLimits(work, "a");
  expect(limits, "子 vitest 报告器没记到 maxWorkers").toHaveLength(1);
  expect(countsFor(perRun, availableParallelism()), `实际 maxWorkers=${String(limits[0])}`).toContain(limits[0]);
});

it("标准 1：本机覆盖把单次上限调成 2 时，同一套最多 2 个测试工作进程同时跑，多出来的文件等前面的跑完", async () => {
  const work = await freshWorkspace();
  await writeOverride(work, "max_workers_per_run = 2\nmax_workers_per_device = 4");
  await addProbes(work, "a", 3, { kind: "release" });
  const suite = startSuite(work, "a", work.localEnv);
  await waitFor("同一套里 2 个小测试开跑", () => readMarks(work, "started").length >= 2 || anyExited(suite));
  expect(suite.exitCode(), suite.output()).toBeUndefined();
  const releasedAt = await release(work, "a");
  expect(await suite.exited, suite.output()).toBe(0);
  const started = readMarks(work, "started");
  const finished = readMarks(work, "finished");
  expect(finished, suite.output()).toHaveLength(3);
  expect(Math.max(...started.map((mark) => mark.poolId)), "VITEST_POOL_ID 超过了单次上限 2").toBeLessThanOrEqual(2);
  expect(started.filter((mark) => mark.at < releasedAt), "放行前应正好有 2 个同时在跑").toHaveLength(2);
  expect(maxOverlap(started, finished)).toBe(2);
});

it.each([
  { key: "max_workers_per_run", toml: "max_workers_per_run = 0" },
  { key: "max_workers_per_run", toml: 'max_workers_per_run = "150%"' },
  { key: "max_workers_per_run", toml: 'max_workers_per_run = "lots"' },
  { key: "max_workers_per_device", toml: "max_workers_per_device = 0" },
])("标准 1：本机覆盖写成 $toml 时越界报错：一个测试都不跑、退出码非 0、报出键名 $key 和配置文件名", async ({ key, toml }) => {
  const work = await freshWorkspace();
  await writeOverride(work, toml);
  await addProbes(work, "a", 1, { kind: "none" });
  const suite = startSuite(work, "a", work.localEnv);
  const code = await suite.exited;
  expect(code, suite.output()).not.toBe(0);
  expect(code, suite.output()).not.toBeNull();
  expect(readMarks(work, "started"), "配置写错时不该开跑任何测试").toEqual([]);
  expect(suite.output()).toContain(key);
  expect(suite.output()).toContain(CONFIG_FILE_NAME);
});

it("标准 2（验收第 1、3 条）：两套同时跑时工作进程总数不超过同设备总名额，第三套排队并打出在等谁，前两套结束后它自己跑完", async () => {
  const work = await freshWorkspace();
  await writeOverride(work, "max_workers_per_run = 2\nmax_workers_per_device = 4");
  for (const name of ["a", "b"]) await addProbes(work, name, 2, { kind: "release" });
  await addProbes(work, "c", 2, { kind: "none" });
  const first = startSuite(work, "a", work.localEnv);
  const second = startSuite(work, "b", work.localEnv);
  await waitFor("前两套的 4 个小测试都开跑", () => readMarks(work, "started").length >= 4 || anyExited(first, second));
  expect(readMarks(work, "started"), outputs(first, second)).toHaveLength(4);
  const holders = [await processTree(first.pid), await processTree(second.pid)];
  const third = startSuite(work, "c", work.localEnv);
  await expectQueued(work, third, holders);
  const releasedAt = await release(work, "a");
  await release(work, "b");
  for (const suite of [first, second, third]) expect(await suite.exited, outputs(suite)).toBe(0);
  const started = readMarks(work, "started");
  const finished = readMarks(work, "finished");
  expect(finished).toHaveLength(6);
  for (const mark of readMarks(work, "started", "c")) expect(mark.at, "第三套要等前两套放出名额后才开跑").toBeGreaterThanOrEqual(releasedAt);
  expect(maxOverlap(started, finished), "同一时刻在跑的测试工作进程超过了同设备总名额 4").toBeLessThanOrEqual(4);
});

it("标准 3（验收第 2 条）：名额占满时，带真实 CI 变量（GITHUB_RUN_ID 等）的那套照跑不排队、也不受单次上限 1 限制；同样情况本机那套要排队", async () => {
  const work = await freshWorkspace();
  await writeOverride(work, "max_workers_per_run = 1\nmax_workers_per_device = 1");
  await addProbes(work, "a", 1, { kind: "release" });
  await addProbes(work, "d", 2, { kind: "barrier", count: 2 });
  await addProbes(work, "e", 1, { kind: "none" });
  const holder = startSuite(work, "a", work.localEnv);
  await waitFor("本机第一套占住唯一的名额、小测试开跑", () => readMarks(work, "started", "a").length === 1 || anyExited(holder));
  expect(holder.exitCode(), outputs(holder)).toBeUndefined();
  const holderPids = await processTree(holder.pid);
  const ci = startSuite(work, "d", work.ciEnv);
  const local = startSuite(work, "e", work.localEnv);
  await waitFor("CI 那一套跑完（或者被名额挡住、打出在等本机那一套）", () => anyExited(ci) || namesAnyPid(ci.output(), holderPids));
  expect(ci.exitCode(), `CI 里不该排队，同一套 2 个小测试要能同时跑\n${outputs(ci)}`).toBe(0);
  const ciStarted = readMarks(work, "started", "d");
  expect(ciStarted).toHaveLength(2);
  expect(Math.max(...ciStarted.map((mark) => mark.poolId)), "CI 里同一套应同时开了 2 个工作进程").toBeGreaterThanOrEqual(2);
  expect(holder.exitCode(), "CI 那一套跑完时本机第一套应还占着名额").toBeUndefined();
  await expectQueued(work, local, [holderPids]);
  await release(work, "a");
  for (const suite of [holder, local]) expect(await suite.exited, outputs(suite)).toBe(0);
});
