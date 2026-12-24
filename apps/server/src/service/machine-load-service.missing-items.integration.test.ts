// 远端探到了但缺一项（只读接口小单的标准 3）：Linux 和 macOS 上缺哪项只空哪项，后面的行不能错位读成它。
// 经 MachineLoadService.probeMachine 真跑一遍探测脚本，读的是假电脑的数据（见 machine-load-probe-test-fixture.ts）。
import { judgeMachineLoad, type MachineLoadSnapshot } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { IDLE_HOST, runLoadProbe, type FakeLoadHost } from "../testing/machine-load-probe-test-fixture.ts";
import { MachineLoadService } from "./machine-load-service.ts";
import { MachineOverviewService, type MachineOverviewTarget } from "./machine-overview-service.ts";

const T0 = 1_766_300_000_000;
const LIMITS = { machineMaxLoadPerCore: 1.5, machineMinAvailableMemPct: 15 };
const REMOTE = { machineCode: "m2", machineName: "fake-remote-box", isLocal: false, connected: true } as const;
/** 每核 1.25，没超线；数字都不一样，读串了看得出来。 */
const FULL: Omit<FakeLoadHost, "os"> = { load1m: 40, cores: 32, availablePct: 57, pressure: "normal" };

interface Reading {
  readonly load: number | null;
  readonly cores: number | null;
  readonly perCore: number | null;
  readonly memory: number | null;
  readonly pressure?: string;
}

interface Case {
  readonly name: string;
  readonly host: Partial<FakeLoadHost>;
  readonly read: Reading;
  readonly state: "busy" | "unknown";
  readonly reasons: readonly string[];
}

const CASES: readonly Case[] = [
  { name: "缺负载", host: { load1m: null }, read: { load: null, cores: 32, perCore: null, memory: 57 }, state: "unknown", reasons: ["machine_load_missing"] },
  { name: "缺核数", host: { cores: null }, read: { load: 40, cores: null, perCore: null, memory: 57 }, state: "unknown", reasons: ["machine_cores_missing"] },
  { name: "缺可用内存", host: { availablePct: null }, read: { load: 40, cores: 32, perCore: 1.25, memory: null }, state: "unknown", reasons: ["machine_memory_missing"] },
  { name: "缺负载和核数", host: { load1m: null, cores: null }, read: { load: null, cores: null, perCore: null, memory: 57 }, state: "unknown", reasons: ["machine_load_missing", "machine_cores_missing"] },
  { name: "缺负载和可用内存", host: { load1m: null, availablePct: null }, read: { load: null, cores: 32, perCore: null, memory: null }, state: "unknown", reasons: ["machine_load_missing", "machine_memory_missing"] },
  { name: "缺核数和可用内存", host: { cores: null, availablePct: null }, read: { load: 40, cores: null, perCore: null, memory: null }, state: "unknown", reasons: ["machine_cores_missing", "machine_memory_missing"] },
  { name: "缺可用内存但负载超线", host: { load1m: 80, availablePct: null }, read: { load: 80, cores: 32, perCore: 2.5, memory: null }, state: "busy", reasons: ["machine_load_high"] },
  { name: "缺负载但可用内存低于线", host: { load1m: null, availablePct: 8 }, read: { load: null, cores: 32, perCore: null, memory: 8 }, state: "busy", reasons: ["machine_memory_pressure"] },
  { name: "缺核数但内存压力 critical", host: { cores: null, pressure: "critical" }, read: { load: 40, cores: null, perCore: null, memory: 57, pressure: "critical" }, state: "busy", reasons: ["machine_memory_pressure"] },
  { name: "缺可用内存但内存压力 critical", host: { availablePct: null, pressure: "critical" }, read: { load: 40, cores: 32, perCore: 1.25, memory: null, pressure: "critical" }, state: "busy", reasons: ["machine_memory_pressure"] },
];

function probe(host: FakeLoadHost): Promise<MachineLoadSnapshot> {
  return new MachineLoadService({ execOnMachine: (...call) => runLoadProbe(call[1], host), nowMs: () => T0 }).probeMachine(REMOTE);
}

function reading(snapshot: MachineLoadSnapshot) {
  const memory = snapshot.availableMemoryPct;
  return {
    status: snapshot.status, load: snapshot.loadAvg1m, cores: snapshot.cpuCores, perCore: snapshot.loadPerCore,
    memory: memory === null ? null : Math.round(memory * 100) / 100, pressure: snapshot.memoryPressure,
  };
}

describe.each(["Linux", "Darwin"] as const)("[标准 3] 远端是 %s", (os) => {
  it("缺哪项只空哪项，别的照实给；超线的判忙，否则查不到并写明缺哪项", async () => {
    const results = await Promise.all(CASES.map(async ({ name, host }) => {
      const snapshot = await probe({ ...FULL, os, ...host });
      return { name, ...reading(snapshot), verdict: judgeMachineLoad(snapshot, LIMITS) };
    }));
    expect(results).toEqual(CASES.map(({ name, read, state, reasons }) =>
      ({ name, status: "ok", pressure: "normal", ...read, verdict: { state, reasons } })));
  });

  it("三项一项都读不出来，仍算探测失败", async () => {
    const snapshot = await probe({ ...FULL, os, load1m: null, cores: null, availablePct: null });
    expect(reading(snapshot)).toEqual({ status: "probe_failed", load: null, cores: null, perCore: null, memory: null, pressure: "unknown" });
  });
});

const DEV: MachineOverviewTarget = { machineCode: "m2", machineName: "开发机", machineLabel: "开发机", isLocal: false, connected: true };
const MINI: MachineOverviewTarget = { machineCode: "m3", machineName: "客厅 mini", machineLabel: "客厅 mini", isLocal: false, connected: false };
const SPARE: MachineOverviewTarget = { machineCode: "m4", machineName: "备用机（二楼）", machineLabel: "备用机（二楼）", isLocal: false, connected: true };
const BROKEN: MachineOverviewTarget = { ...DEV, machineCode: "m5", machineName: "旧笔记本", machineLabel: "旧笔记本" };

it("[标准 3、4] 接上真的探测服务：断开、超时、失败各有原因，连着的那台数据完整", async () => {
  const loadService = new MachineLoadService({
    execOnMachine: (machineName, argv) => {
      if (machineName === SPARE.machineName) return new Promise(() => undefined);
      if (machineName === BROKEN.machineName) return Promise.resolve(fakeHcExecResult({ code: 1 }));
      return runLoadProbe(argv, { ...IDLE_HOST, load1m: 19.5, availablePct: 50 });
    },
    nowMs: () => T0,
  });
  const service = new MachineOverviewService({
    listTargets: () => [DEV, MINI, SPARE, BROKEN], loadService, limits: () => LIMITS, nowMs: () => T0,
  });
  const byCode = new Map((await service.list()).map((entry) => [entry.machineCode, entry]));

  expect(byCode.get("m2")).toMatchObject({
    load: { status: "ok", loadAvg1m: 19.5, cpuCores: 32, availableMemoryPct: 50 }, verdict: { state: "idle", reasons: [] },
  });
  expect(byCode.get("m3")?.verdict).toEqual({ state: "unknown", reasons: ["machine_unreachable"] });
  expect(byCode.get("m4")?.verdict).toEqual({ state: "unknown", reasons: ["machine_probe_timeout"] });
  expect(byCode.get("m5")?.verdict).toEqual({ state: "unknown", reasons: ["machine_probe_failed"] });
});
