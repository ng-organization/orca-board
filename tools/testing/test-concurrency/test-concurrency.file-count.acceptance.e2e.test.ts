// #1341 验收测试（e2e 项目）：要几个测试名额，按这次真要跑几个文件算，不再一律按单次上限要。
// 只测外部行为：每一套都经仓库真实入口 `pnpm test` 起（沙箱和小测试见同目录 test-concurrency.acceptance.e2e-helper.ts），
// 只看名额账上占了几个、谁在同时跑、有没有排队提示、退出码和输出，不导入实现模块。
//
// 本文件钉住的外部约定（都是现有行为，本单不改）：
// - 名额账：<stateDir>/test-concurrency/leases.toml，每个占着名额的运行一条 [[leases]]，slots 是占的个数。
// - 排队时输出里有「等待本机测试名额」；写的并发数真被同设备上限压下来时，输出里有「超过同设备上限」。
//
// 写测试时（功能还没做）预期的红绿：
// - 标准 1、2 红；标准 4「写得比文件数多」「压下来才提示」红。红在名额要多了，不是小测试没跑起来。
// - 标准 3、4「写得比文件数少」、5、6 绿：是护栏，防改过头（把够多文件的那套也压小、把自己写的数当没写、
//   没有文件也去排队、把压小的数漏给里层的子 vitest）。
// 标准 7（监视模式、真实 CI）：CI 由 test-concurrency.acceptance.e2e.test.ts 的标准 3 管，监视模式由单测管。
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  addNestedProbe,
  addProbes,
  createWorkspace,
  disposeWorkspace,
  readLeaseSlots,
  readMarks,
  release,
  startSuite,
  writeOverride,
  type Suite,
  type Workspace,
} from "./test-concurrency.acceptance.e2e-helper.ts";

const WAIT_MS = 15_000;
const QUEUE_NOTICE = "等待本机测试名额";
const CLAMP_NOTICE = "超过同设备上限";

const workspaces: Workspace[] = [];

afterEach(async () => {
  // 后建的先收：外层的进程组停了，里层工作区才没人用。
  for (const work of workspaces.splice(0).reverse()) await disposeWorkspace(work);
});

async function freshWorkspace(perRun: number, perDevice: number): Promise<Workspace> {
  const created = await createWorkspace();
  // 子运行的短目录默认建在整台机器共用的 /tmp；测试失败时进程组被直接杀掉、来不及自己删，所以也放进工作区一起收。
  const work = { ...created, localEnv: { ...created.localEnv, ORCA_SHORT_SOCKET_BASE_DIR: join(created.root, "tmp") } };
  workspaces.push(work);
  await writeOverride(work, `max_workers_per_run = ${String(perRun)}\nmax_workers_per_device = ${String(perDevice)}`);
  return work;
}

async function waitFor(message: string, check: () => boolean): Promise<void> {
  await expect.poll(check, { timeout: WAIT_MS, interval: 50, message }).toBe(true);
}

function outputs(...suites: readonly Suite[]): string {
  return suites.map((suite) => `--- 第 ${suite.name} 套 ---\n${suite.output()}`).join("\n");
}

function startedCount(work: Workspace, suite: string): number {
  return readMarks(work, "started", suite).length;
}

/** 等到每一套都有指定个数的小测试停在放行口；有人排队或提前退出就不等了，直接报出来。 */
async function expectAllHolding(work: Workspace, expected: ReadonlyMap<Suite, number>): Promise<void> {
  const suites = [...expected.keys()];
  const allHolding = (): boolean => [...expected].every(([suite, count]) => startedCount(work, suite.name) >= count);
  const blocked = (): boolean => suites.some((suite) => suite.exitCode() !== undefined || suite.output().includes(QUEUE_NOTICE));
  await waitFor("每一套的小测试都开跑（或者有一套在排队、提前退出）", () => allHolding() || blocked());
  for (const suite of suites) expect(suite.output(), `第 ${suite.name} 套不该排队`).not.toContain(QUEUE_NOTICE);
  for (const [suite, count] of expected) {
    expect(suite.exitCode(), outputs(suite)).toBeUndefined();
    expect(startedCount(work, suite.name), outputs(suite)).toBe(count);
  }
}

async function releaseAndExpectPass(work: Workspace, ...suites: readonly Suite[]): Promise<void> {
  for (const suite of suites) await release(work, suite.name);
  for (const suite of suites) expect(await suite.exited, outputs(suite)).toBe(0);
}

it("标准 1：总名额 2、单次上限 2 时，两条各跑一个文件的命令同时跑、不互相等，名额账上各占 1 个", async () => {
  const work = await freshWorkspace(2, 2);
  for (const name of ["a", "b"]) await addProbes(work, name, 1, { kind: "release" });
  const first = startSuite(work, "a", work.localEnv);
  const second = startSuite(work, "b", work.localEnv);
  await expectAllHolding(work, new Map([[first, 1], [second, 1]]));
  expect(readLeaseSlots(work)).toEqual([1, 1]);
  await releaseAndExpectPass(work, first, second);
});

it("标准 2：按筛完剩下的文件数算：3 个文件只点名 1 个、用项目筛掉 2 个只剩 1 个，都只占 1 个名额", async () => {
  const work = await freshWorkspace(3, 6);
  await addProbes(work, "named", 3, { kind: "release" });
  await addProbes(work, "project", 1, { kind: "release" });
  await addProbes(work, "project", 2, { kind: "release" }, "integration");
  const named = startSuite(work, "named", work.localEnv, { onlyIndex: 2 });
  const project = startSuite(work, "project", work.localEnv);
  await expectAllHolding(work, new Map([[named, 1], [project, 1]]));
  expect(readLeaseSlots(work), "点名的、按项目筛的各占几个").toEqual([1, 1]);
  await releaseAndExpectPass(work, named, project);
});

it("标准 3：文件数等于或多于单次上限 2 时，照旧占 2 个名额、同时跑 2 个", async () => {
  const work = await freshWorkspace(2, 4);
  await addProbes(work, "more", 3, { kind: "release" });
  await addProbes(work, "equal", 2, { kind: "release" });
  const more = startSuite(work, "more", work.localEnv);
  const equal = startSuite(work, "equal", work.localEnv);
  await expectAllHolding(work, new Map([[more, 2], [equal, 2]]));
  expect(readLeaseSlots(work)).toEqual([2, 2]);
  await releaseAndExpectPass(work, more, equal);
});

it("标准 4：自己写的并发数比文件数多时按文件数占：1 个文件写 --maxWorkers 3 或 VITEST_MAX_WORKERS=3，都只占 1 个", async () => {
  const work = await freshWorkspace(2, 6);
  for (const name of ["flag", "env"]) await addProbes(work, name, 1, { kind: "release" });
  const flag = startSuite(work, "flag", work.localEnv, { args: ["--maxWorkers", "3"] });
  const env = startSuite(work, "env", { ...work.localEnv, VITEST_MAX_WORKERS: "3" });
  await expectAllHolding(work, new Map([[flag, 1], [env, 1]]));
  expect(readLeaseSlots(work), "用参数写的、用环境变量写的各占几个").toEqual([1, 1]);
  await releaseAndExpectPass(work, flag, env);
});

it("标准 4：自己写的并发数不比文件数多时照写的数：2 个文件写 1 只占 1 个，3 个文件写 3 占 3 个（可以高过单次上限 2）", async () => {
  const work = await freshWorkspace(2, 4);
  await addProbes(work, "less", 2, { kind: "release" });
  await addProbes(work, "exact", 3, { kind: "release" });
  const less = startSuite(work, "less", { ...work.localEnv, VITEST_MAX_WORKERS: "1" });
  const exact = startSuite(work, "exact", work.localEnv, { args: ["--maxWorkers", "3"] });
  await expectAllHolding(work, new Map([[less, 1], [exact, 3]]));
  expect(readLeaseSlots(work)).toEqual([1, 3]);
  await releaseAndExpectPass(work, less, exact);
});

it("标准 4：写的并发数真被同设备上限压下来才提示：上限 2、都写 9，3 个文件的有提示，1 个文件的没有", async () => {
  const work = await freshWorkspace(2, 2);
  await addProbes(work, "clamped", 3, { kind: "none" });
  await addProbes(work, "single", 1, { kind: "none" });
  const args = ["--maxWorkers", "9"];
  const clamped = startSuite(work, "clamped", work.localEnv, { args });
  expect(await clamped.exited, outputs(clamped)).toBe(0);
  expect(clamped.output(), "3 个文件被压到 2 个，要照旧提示").toContain(CLAMP_NOTICE);
  const single = startSuite(work, "single", work.localEnv, { args });
  expect(await single.exited, outputs(single)).toBe(0);
  expect(single.output(), "1 个文件本来就只要 1 个，没被上限压").not.toContain(CLAMP_NOTICE);
});

it("标准 5：名额被别人占满时，筛完一个文件都不剩的命令立刻报没有测试退出，不排队、名额账上不留东西", async () => {
  const work = await freshWorkspace(2, 2);
  await addProbes(work, "holder", 2, { kind: "release" });
  await addProbes(work, "queued", 1, { kind: "none" });
  const holder = startSuite(work, "holder", work.localEnv);
  await expectAllHolding(work, new Map([[holder, 2]]));
  // 对照：有文件要跑的这时确实要排队，证明名额真的满了。
  const queued = startSuite(work, "queued", work.localEnv);
  await waitFor("有文件的那条在排队", () => queued.output().includes(QUEUE_NOTICE) || queued.exitCode() !== undefined);
  expect(queued.exitCode(), outputs(queued)).toBeUndefined();
  const empty = startSuite(work, "empty", work.localEnv);
  await waitFor("没有文件的那条自己退出（或者去排队了）", () => empty.exitCode() !== undefined || empty.output().includes(QUEUE_NOTICE));
  expect(empty.output()).not.toContain(QUEUE_NOTICE);
  expect(empty.exitCode(), outputs(empty)).toBe(1);
  expect(empty.output()).toContain("No test files found");
  expect(holder.exitCode(), "没有文件的那条退出时，占满名额的那条应还在跑").toBeUndefined();
  expect(readLeaseSlots(work), "名额账上只有占满名额的那条").toEqual([2]);
  await releaseAndExpectPass(work, holder, queued);
  expect(readLeaseSlots(work), "都跑完后名额账要空").toEqual([]);
});

it("标准 6：外面只跑 1 个文件时，这个测试里再起的子 vitest 按自己的 2 个文件算，2 个能同时跑", async () => {
  const inner = await freshWorkspace(2, 2);
  await addProbes(inner, "inner", 2, { kind: "release" });
  const outer = await freshWorkspace(2, 2);
  await addNestedProbe(outer, "outer", inner, "inner");
  const suite = startSuite(outer, "outer", outer.localEnv);
  await waitFor("里层 2 个小测试同时停在放行口（一直等不到就是里层被压成了 1 个）", () =>
    startedCount(inner, "inner") >= 2 || suite.exitCode() !== undefined);
  expect(suite.exitCode(), outputs(suite)).toBeUndefined();
  await release(inner, "inner");
  expect(await suite.exited, outputs(suite)).toBe(0);
  expect(readMarks(inner, "finished", "inner")).toHaveLength(2);
});
