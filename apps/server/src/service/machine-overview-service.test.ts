// #1257 验收测试（标准 1、3、4：列出各台电脑的服务）。
// 被测代码工人动手前还不存在：新增 apps/server/src/service/machine-overview-service.ts。
// 测试即约定，照此实现，测试一字不改应全绿：
//   interface MachineOverviewTarget extends MachineLoadProbeTarget { machineLabel: string | null }
//     （machineName 是交给 hc 的登记名；machineLabel 是看板别处用的显示名，即 MachineRegistry.getMachineLabel 的结果）
//   interface MachineOverviewServiceDeps {
//     listTargets: () => readonly MachineOverviewTarget[];              // 设备列表从外面传入，每次 list() 现取
//     loadService: Pick<MachineLoadService, "probeMachine">;            // 探测从外面传入
//     limits: () => MachineLoadLimits;                                  // 界线每次 list() 现取，不在构造时存下
//     nowMs?: () => number;
//   }
//   class MachineOverviewService { constructor(deps); list(): Promise<readonly MachineOverviewEntry[]> }
// - MachineLoadLimits、MachineOverviewEntry、judgeMachineLoad 见 packages/contract/src/work-groups/machine-load-verdict.test.ts 开头。
// - 各台同时探测；探测自己不回来时，服务最迟 4 秒（探测时限 3 秒加 1 秒）也要返回，那台记 probe_timeout。
// - 探测抛错的那台记 probe_failed，错误原文不进结果。
// - 本机固定第一，其余先后不限。
// 时间全用假时钟拨，不真等。
import type { MachineLoadSnapshot } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { MachineLoadService, type MachineLoadProbeTarget } from "./machine-load-service.ts";
import { MachineOverviewService, type MachineOverviewTarget } from "./machine-overview-service.ts";

const T0 = 1_766_300_000_000;
const RESPONSE_LIMIT_MS = 4_000;
const LIMITS = { machineMaxLoadPerCore: 1.5, machineMinAvailableMemPct: 15 };

const LOCAL: MachineOverviewTarget = { machineCode: "m1", machineName: "study-macbook", machineLabel: "书房 MacBook", isLocal: true, connected: true };
const DEV: MachineOverviewTarget = { machineCode: "m2", machineName: "开发机", machineLabel: "开发机", isLocal: false, connected: true };
const MINI: MachineOverviewTarget = { machineCode: "m3", machineName: "客厅 mini", machineLabel: "客厅 mini", isLocal: false, connected: false };
const SPARE: MachineOverviewTarget = { machineCode: "m4", machineName: "备用机（二楼）", machineLabel: "备用机（二楼）", isLocal: false, connected: true };

type Probe = (target: MachineLoadProbeTarget) => Promise<MachineLoadSnapshot>;

function healthy(target: MachineLoadProbeTarget): MachineLoadSnapshot {
  return {
    machineCode: target.machineCode, status: "ok", loadAvg1m: 16, cpuCores: 32, loadPerCore: 0.5,
    availableMemoryPct: 57, memoryPressure: "normal", sampledAtMs: T0,
  };
}

function overview(targets: readonly MachineOverviewTarget[], probeMachine: Probe, limits = () => LIMITS): MachineOverviewService {
  return new MachineOverviewService({ listTargets: () => targets, loadService: { probeMachine }, limits, nowMs: () => T0 });
}

/** 把假时钟拨到接口该返回的时限，返回结果；到点还没返回就报错。 */
async function listWithinLimit(service: MachineOverviewService) {
  const pending = service.list();
  await vi.advanceTimersByTimeAsync(RESPONSE_LIMIT_MS);
  const outcome = await Promise.race([pending, Promise.resolve(null)]);
  if (outcome === null) throw new Error("过了 4 秒还没返回");
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("[标准 1] 本机、连着的、断开的都列出来，本机排第一，显示名照传入的给", async () => {
  const entries = await listWithinLimit(overview([MINI, DEV, LOCAL], (target) => Promise.resolve(healthy(target))));
  expect(entries[0]).toMatchObject({ machineCode: "m1", machineLabel: "书房 MacBook", isLocal: true });
  expect(entries.slice(1).map(({ machineCode, machineLabel, isLocal }) => ({ machineCode, machineLabel, isLocal }))
    .sort((a, b) => a.machineCode.localeCompare(b.machineCode))).toEqual([
    { machineCode: "m2", machineLabel: "开发机", isLocal: false },
    { machineCode: "m3", machineLabel: "客厅 mini", isLocal: false },
  ]);
});

it("[标准 2] 界线每次现取：改了以后再查，忙不忙跟着变", async () => {
  let limits = LIMITS;
  const service = overview([LOCAL], (target) => Promise.resolve(healthy(target)), () => limits);
  expect((await listWithinLimit(service))[0]?.verdict).toEqual({ state: "idle", reasons: [] });
  limits = { ...LIMITS, machineMaxLoadPerCore: 0.4 };
  expect((await listWithinLimit(service))[0]?.verdict).toEqual({ state: "busy", reasons: ["machine_load_high"] });
});

const LINUX_OUTPUT = ["Linux", "19.50 18.00 16.00 3/900 4242", "32", "MemTotal: 64000000 kB", "MemAvailable: 32000000 kB"].join("\n");

it("[标准 3、4] 接上真的探测服务：断开、超时、失败各有原因，连着的那台数据完整", async () => {
  const loadService = new MachineLoadService({
    execOnMachine: (machineName) => {
      if (machineName === SPARE.machineName) return new Promise(() => undefined);
      const code = machineName === "旧笔记本" ? 1 : 0;
      return Promise.resolve(fakeHcExecResult({ code, stdout: LINUX_OUTPUT }));
    },
    nowMs: () => T0,
  });
  const broken: MachineOverviewTarget = { ...DEV, machineCode: "m5", machineName: "旧笔记本", machineLabel: "旧笔记本" };
  const entries = await listWithinLimit(overview([DEV, MINI, SPARE, broken], (target) => loadService.probeMachine(target)));
  const byCode = new Map(entries.map((entry) => [entry.machineCode, entry]));
  expect(byCode.get("m2")).toMatchObject({
    load: { status: "ok", loadAvg1m: 19.5, cpuCores: 32, availableMemoryPct: 50 }, verdict: { state: "idle", reasons: [] },
  });
  expect(byCode.get("m3")?.verdict).toEqual({ state: "unknown", reasons: ["machine_unreachable"] });
  expect(byCode.get("m4")?.verdict).toEqual({ state: "unknown", reasons: ["machine_probe_timeout"] });
  expect(byCode.get("m5")?.verdict).toEqual({ state: "unknown", reasons: ["machine_probe_failed"] });
});

describe("[标准 4] 一台查不到，不拖住别的电脑", () => {
  it.each([
    { name: "一台远端卡住", stuck: ["m4"] },
    { name: "本机自己卡住", stuck: ["m1"] },
    { name: "两台同时卡住，时限不叠加", stuck: ["m1", "m4"] },
  ])("$name：4 秒内返回，卡住的写超时，其余数据完整", async ({ stuck }) => {
    const targets = [LOCAL, SPARE, DEV];
    const entries = await listWithinLimit(overview(targets, (target) =>
      stuck.includes(target.machineCode) ? new Promise(() => undefined) : Promise.resolve(healthy(target))));
    expect(entries.map((entry) => entry.machineCode).sort()).toEqual(["m1", "m2", "m4"]);
    const stuckEntries = entries.filter((entry) => stuck.includes(entry.machineCode));
    expect(stuckEntries.map((entry) => entry.load.status)).toEqual(stuck.map(() => "probe_timeout"));
    expect(stuckEntries.map((entry) => entry.verdict)).toEqual(stuck.map(() => ({ state: "unknown", reasons: ["machine_probe_timeout"] })));
    const rest = entries.filter((entry) => !stuck.includes(entry.machineCode));
    expect(rest.map((entry) => entry.load)).toEqual(rest.map((entry) => healthy({ ...DEV, machineCode: entry.machineCode })));
    expect(rest.map((entry) => entry.verdict.state)).toEqual(rest.map(() => "idle"));
  });

  it("一台探测抛错：只有那台写失败，错误原文不带出来", async () => {
    const entries = await listWithinLimit(overview([LOCAL, DEV], (target) =>
      target.isLocal ? Promise.resolve(healthy(target)) : Promise.reject(new Error("ssh: secret-host.example refused"))));
    expect(entries.map((entry) => entry.verdict)).toEqual([
      { state: "idle", reasons: [] },
      { state: "unknown", reasons: ["machine_probe_failed"] },
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret-host");
  });
});
