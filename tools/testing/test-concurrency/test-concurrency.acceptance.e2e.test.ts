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
const FRACTION_RE = /^(?:[1-9]|[1-9][0-9])%$/u;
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

async function expectQueued(work: Workspace, queued: Suite, holders: readonly ReadonlySet<number>[]): Promise<void> {
  const namesAllHolders = (): boolean => holders.every((pids) => namesAnyPid(queued.output(), pids));
  await waitFor(`第 ${queued.name} 套打出在等谁，或者它的小测试已经开跑`, () =>
    namesAllHolders() || readMarks(work, "started", queued.name).length > 0 || anyExited(queued));
  expect(readMarks(work, "started", queued.name), `名额占满时第 ${queued.name} 套不该开跑\n${outputs(queued)}`).toEqual([]);
  expect(queued.exitCode(), outputs(queued)).toBeUndefined();
  expect(namesAllHolders(), `第 ${queued.name} 套要打出占着名额的每一套的进程号\n${outputs(queued)}`).toBe(true);
}

function readDefaultSetting(key: string): string {
  if (!existsSync(DEFAULT_CONFIG_FILE)) return "<缺失>";
  const line = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(?:"([^"\\n]*)"|'([^'\\n]*)'|([0-9]+))[ \\t]*(?:#.*)?$`, "mu");
  const match = line.exec(readFileSync(DEFAULT_CONFIG_FILE, "utf8"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "<缺失>";
}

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
