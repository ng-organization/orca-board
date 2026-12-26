import { describe, expect, it } from "vitest";
import * as contractRoot from "../index.ts";
import * as verdictModule from "./machine-load-verdict.ts";
import * as selectionModule from "./machine-selection.ts";

const { MACHINE_MEMORY_PRESSURES, judgeMachineLoad } = verdictModule;
const { rankCandidateMachines } = selectionModule;
type MachineLoadSnapshot = verdictModule.MachineLoadSnapshot;

const LIMITS = { machineMaxLoadPerCore: 1.5, machineMinAvailableMemPct: 15 } as const;

function okSnapshot(overrides: Partial<MachineLoadSnapshot> = {}): MachineLoadSnapshot {
  const loadPerCore = overrides.loadPerCore === undefined ? 0.5 : overrides.loadPerCore;
  return {
    machineCode: "m2", status: "ok", cpuCores: 32, loadPerCore,
    loadAvg1m: loadPerCore === null ? null : loadPerCore * 32,
    availableMemoryPct: 57, memoryPressure: "normal", sampledAtMs: 1_766_300_000_000, ...overrides,
  };
}

function failedSnapshot(status: MachineLoadSnapshot["status"]): MachineLoadSnapshot {
  return {
    machineCode: "m2", status, loadAvg1m: null, cpuCores: null, loadPerCore: null,
    availableMemoryPct: null, memoryPressure: "unknown", sampledAtMs: 1_766_300_000_000,
  };
}

describe("[标准 2] 任一条超线就是忙，并说清是处理器还是内存", () => {
  it.each([
    { name: "每核负载超过界线", overrides: { loadPerCore: 1.51 }, reasons: ["machine_load_high"] },
    { name: "可用内存低于界线", overrides: { availableMemoryPct: 14.9 }, reasons: ["machine_memory_pressure"] },
    { name: "内存压力 warn，可用内存还够", overrides: { memoryPressure: "warn" }, reasons: ["machine_memory_pressure"] },
    { name: "内存压力 critical，可用内存还够", overrides: { memoryPressure: "critical" }, reasons: ["machine_memory_pressure"] },
    { name: "可用内存低于界线又有压力，内存只报一次", overrides: { availableMemoryPct: 3, memoryPressure: "critical" }, reasons: ["machine_memory_pressure"] },
    { name: "处理器和内存都超线，两个原因都报", overrides: { loadPerCore: 2.4, availableMemoryPct: 8 }, reasons: ["machine_load_high", "machine_memory_pressure"] },
  ] as const)("$name", ({ overrides, reasons }) => {
    expect(judgeMachineLoad(okSnapshot(overrides), LIMITS)).toEqual({ state: "busy", reasons });
  });

  it.each([
    { name: "都在界线以内", overrides: {} },
    { name: "每核负载刚好等于界线，不算超过", overrides: { loadPerCore: 1.5 } },
    { name: "可用内存刚好等于界线，不算低于", overrides: { availableMemoryPct: 15 } },
    { name: "负载真是 0，不当成缺项", overrides: { loadPerCore: 0 } },
    { name: "内存压力读不出，其余三项都在", overrides: { memoryPressure: "unknown" } },
  ] as const)("空闲：$name", ({ overrides }) => {
    expect(judgeMachineLoad(okSnapshot(overrides), LIMITS)).toEqual({ state: "idle", reasons: [] });
  });

  it("界线改了，同一份数据的结果跟着变", () => {
    const load = okSnapshot({ loadPerCore: 1.2, availableMemoryPct: 30 });
    expect(judgeMachineLoad(load, LIMITS).state).toBe("idle");
    expect(judgeMachineLoad(load, { ...LIMITS, machineMaxLoadPerCore: 1 })).toEqual({ state: "busy", reasons: ["machine_load_high"] });
    expect(judgeMachineLoad(load, { ...LIMITS, machineMinAvailableMemPct: 40 })).toEqual({ state: "busy", reasons: ["machine_memory_pressure"] });
  });
});

describe("[标准 3] 查不到各有原因，不当成空闲", () => {
  it.each([
    { name: "连不上", status: "unreachable", reason: "machine_unreachable" },
    { name: "探测超时", status: "probe_timeout", reason: "machine_probe_timeout" },
    { name: "探测失败", status: "probe_failed", reason: "machine_probe_failed" },
  ] as const)("$name", ({ status, reason }) => {
    expect(judgeMachineLoad(failedSnapshot(status), LIMITS)).toEqual({ state: "unknown", reasons: [reason] });
  });

  it.each([
    { name: "缺负载", overrides: { loadPerCore: null }, reasons: ["machine_load_missing"] },
    { name: "缺核数", overrides: { loadPerCore: null, loadAvg1m: 19.5, cpuCores: null }, reasons: ["machine_cores_missing"] },
    { name: "缺可用内存", overrides: { availableMemoryPct: null }, reasons: ["machine_memory_missing"] },
    { name: "三项都缺", overrides: { loadPerCore: null, cpuCores: null, availableMemoryPct: null }, reasons: ["machine_load_missing", "machine_cores_missing", "machine_memory_missing"] },
  ] as const)("探到了但$name，别的没超线：查不到", ({ overrides, reasons }) => {
    const verdict = judgeMachineLoad(okSnapshot(overrides), LIMITS);
    expect(verdict.state).toBe("unknown");
    expect([...verdict.reasons].sort()).toEqual([...reasons].sort());
  });

  it.each([
    { name: "缺可用内存，处理器超线", overrides: { loadPerCore: 2.4, availableMemoryPct: null }, reasons: ["machine_load_high"] },
    { name: "缺可用内存，内存压力 critical", overrides: { availableMemoryPct: null, memoryPressure: "critical" }, reasons: ["machine_memory_pressure"] },
    { name: "缺负载，可用内存低于界线", overrides: { loadPerCore: null, availableMemoryPct: 8 }, reasons: ["machine_memory_pressure"] },
    { name: "缺核数，内存压力 warn", overrides: { loadPerCore: null, loadAvg1m: 40, cpuCores: null, memoryPressure: "warn" }, reasons: ["machine_memory_pressure"] },
  ] as const)("缺一项但别的已经超线，照样是忙：$name", ({ overrides, reasons }) => {
    expect(judgeMachineLoad(okSnapshot(overrides), LIMITS)).toEqual({ state: "busy", reasons });
  });
});

function dispatchOutcome(load: MachineLoadSnapshot) {
  const ranked = rankCandidateMachines({
    candidates: [{ machineCode: load.machineCode, registered: true, configOrder: 0 }],
    snapshots: new Map([[load.machineCode, load]]),
    heavyTaskLoads: new Map(), exemptFromLoadAdmission: false, limits: LIMITS,
  });
  const reasons = [...ranked.deferred, ...ranked.rejected].flatMap((entry) => entry.allReasons ?? [entry.reason]);
  return { load, admitted: ranked.admitted.length, deferred: ranked.deferred.length, rejected: ranked.rejected.length, reasons: reasons.sort() };
}

function expectedOutcome(load: MachineLoadSnapshot) {
  const { state, reasons } = judgeMachineLoad(load, LIMITS);
  const idle = state === "idle";
  return { load, admitted: idle ? 1 : 0, deferred: idle ? 0 : 1, rejected: 0, reasons: [...reasons].sort() };
}

it("[标准 2、3、11] 看板写的忙不忙和原因，跟派活时挑电脑的判法处处一致：完整的、缺项的、没探到的都比", () => {
  const cpu: readonly Partial<MachineLoadSnapshot>[] = [
    ...[0, 1.49, 1.5, 1.51, 4].map((loadPerCore) => ({ loadPerCore })),
    { loadPerCore: null }, { loadPerCore: null, loadAvg1m: 19.5, cpuCores: null }, { loadPerCore: null, cpuCores: null },
  ];
  const probed = cpu.flatMap((cpuFields) => [0, 14.9, 15, 15.1, 90, null].flatMap((availableMemoryPct) =>
    MACHINE_MEMORY_PRESSURES.map((memoryPressure) => okSnapshot({ ...cpuFields, availableMemoryPct, memoryPressure }))));
  const failed = (["unreachable", "probe_timeout", "probe_failed"] as const).map(failedSnapshot);
  const all = [...probed, ...failed];
  expect(all.map(dispatchOutcome)).toEqual(all.map(expectedOutcome));
});

it("[接口标准 8] 判法这个文件的东西从契约包根就能引到，machine-selection.ts 不再转手", () => {
  const names = Object.keys(verdictModule);
  expect(names).toContain("judgeMachineLoad");
  expect(names.filter((name) => Reflect.get(contractRoot, name) !== Reflect.get(verdictModule, name))).toEqual([]);
  expect(Object.keys(selectionModule).filter((name) => names.includes(name))).toEqual([]);
});
