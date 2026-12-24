// `GET /machine-overview`（workGroups.machineOverview）从接口这一层判，名字里的「标准 N」是只读接口小单的验收标准。
// 后台真起，电脑清单和探测结果是假的；本机那一条读的是跑测试这台机器的真负载，所以不判它忙不忙。
import { AgentIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, type Identity } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { api, statusAndCode } from "../device-pairing-test-fixture.ts";
import { bootOverview, entryOf, stopOverviews } from "../testing/machine-overview-server-test-fixture.ts";

afterEach(async () => {
  await stopOverviews();
  vi.useRealTimers();
});

const NO_DATA = { loadAvg1m: null, cpuCores: null, loadPerCore: null, availableMemoryPct: null, memoryPressure: "unknown" } as const;

it("[标准 1] 本机、连着的、断开的都列出来：本机排第一，其余按设备编号排，显示名跟看板别处一致", async () => {
  const rig = await bootOverview([{ name: "box-beta" }, { name: "box-alpha", offline: true }, { name: "box-gamma" }]);
  rig.reverseListing();

  const entries = await rig.overview();

  expect(entries.map(({ machineCode, isLocal }) => ({ machineCode, isLocal }))).toEqual([
    { machineCode: "m1", isLocal: true }, { machineCode: "m2", isLocal: false }, { machineCode: "m3", isLocal: false }, { machineCode: "m4", isLocal: false },
  ]);
  expect(entries.map((entry) => entry.machineLabel)).toEqual(
    [LOCAL_MACHINE_CODE, "m2", "m3", "m4"].map((code) => rig.server.boardService.getMachineLabel?.(code)));
  expect(entries.slice(1).map((entry) => entry.machineLabel)).toEqual(["box-beta", "box-alpha", "box-gamma"]);
  expect(entries.map((entry) => entry.load.machineCode)).toEqual(entries.map((entry) => entry.machineCode));
  expect(entries[0]?.load.status).toBe("ok");
});

it("[标准 2] 忙的界线每次请求从配置读：改了本机覆写，不重启，结果跟着变", async () => {
  const rig = await bootOverview([{ name: "box-beta" }]);
  const verdict = async () => entryOf(await rig.overview(), "box-beta").verdict;

  expect(await verdict()).toEqual({ state: "idle", reasons: [] });
  rig.writeLimits("machine_max_load_per_core = 0.4");
  expect(await verdict()).toEqual({ state: "busy", reasons: ["machine_load_high"] });
  rig.writeLimits("machine_min_available_mem_pct = 60");
  expect(await verdict()).toEqual({ state: "busy", reasons: ["machine_memory_pressure"] });
});

it("[标准 3] 连不上、超时、失败各写各的原因且数值是 null；缺一项只空那一项", async () => {
  const rig = await bootOverview([
    { name: "box-off", offline: true },
    { name: "box-exit", probe: "exit" },
    { name: "box-late", probe: "timed_out" },
    { name: "box-gap", probe: { availablePct: null } },
    { name: "box-gap-busy", probe: { load1m: 80, availablePct: null } },
  ]);

  const entries = await rig.overview();

  const failed = [["box-off", "unreachable"], ["box-exit", "probe_failed"], ["box-late", "probe_timeout"]] as const;
  for (const [name, status] of failed) {
    expect(entryOf(entries, name).load, name).toMatchObject({ status, ...NO_DATA });
    expect(entryOf(entries, name).verdict, name).toEqual({ state: "unknown", reasons: [`machine_${status}`] });
  }
  expect(entryOf(entries, "box-gap")).toMatchObject({
    load: { status: "ok", loadAvg1m: 16, cpuCores: 32, loadPerCore: 0.5, availableMemoryPct: null, memoryPressure: "normal" },
    verdict: { state: "unknown", reasons: ["machine_memory_missing"] },
  });
  expect(entryOf(entries, "box-gap-busy")).toMatchObject({
    load: { status: "ok", loadAvg1m: 80, loadPerCore: 2.5, availableMemoryPct: null },
    verdict: { state: "busy", reasons: ["machine_load_high"] },
  });
});

it("[标准 4] 两台一直不回：接口 4 秒内返回，其余各台数据完整", async () => {
  const rig = await bootOverview([{ name: "box-stuck", probe: "hang" }, { name: "box-beta" }, { name: "box-stuck-too", probe: "hang" }]);
  const startedAt = performance.now();

  const entries = await rig.overview();

  expect(performance.now() - startedAt).toBeLessThan(4_000);
  for (const name of ["box-stuck", "box-stuck-too"]) {
    expect(entryOf(entries, name).verdict).toEqual({ state: "unknown", reasons: ["machine_probe_timeout"] });
  }
  const healthy = entryOf(entries, "box-beta").load;
  expect(healthy).toMatchObject({ status: "ok", loadAvg1m: 16, cpuCores: 32, loadPerCore: 0.5 });
  expect(healthy.availableMemoryPct).toBeCloseTo(57, 5);
  expect(entries[0]?.load.status).toBe("ok");
});

it("[标准 5] 只有交办人能调：各种角色、单独起的 AI 回 403，不带凭证回 401，被拒时不探测", async () => {
  const rig = await bootOverview([{ name: "box-beta" }]);
  const projectId = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
  const inGroup = { kind: "role", machineCode: LOCAL_MACHINE_CODE, projectId, workGroupId: "m1:wg-101-abc123", issueNumber: 101 } as const;
  const identities: readonly Identity[] = [
    ...["lead", "worker", "reviewer", "verifier"].map((role): Identity => ({ ...inGroup, role })),
    { kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId, workGroupId: null, issueNumber: null },
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse("m1:t_9") },
  ];

  const denied = await Promise.all(identities.map((identity) => rig.get(rig.server.authService.issueCredential(identity).token)));
  const anonymous = await api(rig.server, "GET", "/machine-overview");

  expect(denied.map(statusAndCode)).toEqual(identities.map(() => ({ status: 403, code: "FORBIDDEN" })));
  expect(statusAndCode(anonymous)).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect([...denied, anonymous].map((result) => result.text).join("")).not.toContain("box-beta");
  expect(rig.probed).toEqual([]);
  await rig.overview();
  expect(rig.probed).toEqual(["box-beta"]);
});

it("[标准 6] 探测出错、超时时，日志里没有机器名、地址和错误原文，返回里也没有地址和错误原文", async () => {
  const rig = await bootOverview([{ name: "box-refused", probe: "reject" }, { name: "box-denied", probe: "exit" }, { name: "box-stuck", probe: "hang" }]);
  rig.logLines.length = 0;

  const result = await rig.get(rig.server.ownerToken);

  expect(result.status).toBe(200);
  const leaks = [".invalid", "someone", "refused for", ": denied", "/home/"];
  for (const leak of leaks) expect(result.text, `返回里出现了 ${leak}`).not.toContain(leak);
  const logged = rig.logLines.join("\n");
  for (const leak of [...leaks, "box-refused", "box-denied", "box-stuck"]) expect(logged, `日志里出现了 ${leak}`).not.toContain(leak);
});

it("[标准 7] 只在有请求时探测：没人查时过 10 分钟一次都不探，查过以后也不自己接着探", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
  const rig = await bootOverview([{ name: "box-beta" }, { name: "box-off", offline: true }]);

  await vi.advanceTimersByTimeAsync(600_000);
  expect(rig.probed).toEqual([]);
  await rig.overview();
  expect(rig.probed).toEqual(["box-beta"]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(rig.probed).toEqual(["box-beta"]);
});
