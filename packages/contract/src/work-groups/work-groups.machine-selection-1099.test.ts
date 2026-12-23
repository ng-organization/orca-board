// #1099 验收测试（标准 1：选设备依据契约与防泄露边界；标准 2：rankCandidateMachines / resolveEffectiveMaxHeavyTasks 全分支与埋错）。
// 被测代码工人动手前还不存在：新增 packages/contract/src/work-groups/machine-selection.ts，并从 packages/contract/src/index.ts 导出。
// 测试经 "../index.ts" 命名空间按名字取导出，没有功能代码时 typecheck / lint 照过、vitest 必红。
// 测试即约定，小单没写死的地方这样定（照此实现，测试一字不改应全绿）：
// - 从 @orca-board/contract 导出（zod schema）：
//     MachineMemoryPressureSchema   z.enum(["normal", "warn", "critical", "unknown"])
//     MachineLoadStatusSchema       z.enum(["ok", "unreachable", "probe_timeout", "probe_failed"])
//     MachineLoadSnapshotSchema     { machineCode: MachineCode; status; loadAvg1m: number | null; cpuCores: number | null;
//                                     loadPerCore: number | null; availableMemoryPct: number | null; memoryPressure; sampledAtMs: number }
//     MachineSkipReasonSchema       z.enum([...第一类 6 个, ...第二类 6 个])（原因码照小单原文）
//     MachineSelectionRecordSchema  z.strictObject({ selectedMachineCode: MachineCode | null; queued: boolean; queueEntryId?: string;
//                                     totalCandidates: number; skippedByReason: Record<string, number>;
//                                     skippedSample: 最多 8 条，每条 strictObject { machineCode; reason; allReasons? } })
// - resolveEffectiveMaxHeavyTasks(cpuCores: number, limits: MachineAdmissionLimits, machineOverrideMaxHeavyTasks: number | undefined)
//     → number | null（null = 不限）
// - rankCandidateMachines(input) 同步、无副作用。input：
//     candidates: readonly { machineCode: MachineCode; registered: boolean; configOrder: number; overrideMaxHeavyTasks?: number }[]
//     snapshots: ReadonlyMap<MachineCode, MachineLoadSnapshot>   （缺键 = 没有快照，按 machine_unreachable）
//     heavyTaskLoads: ReadonlyMap<MachineCode, number>          （各设备 effectiveHeavyTaskLoad，缺键按 0）
//     effectiveHeavyWorkload: boolean
//     exemptFromLoadAdmission: boolean
//     limits: MachineAdmissionLimits = { machineMaxLoadPerCore: number; machineMinAvailableMemPct: number; machineCoresPerHeavyTask: number }
//   返回 { admitted, deferred, rejected, shouldQueue, record }：
//     admitted   可准入设备，最该选的在前，每项至少 { machineCode, memoryCriticalWarning?: boolean }
//     deferred   第一类暂缓可排队，每项 { machineCode, reason, allReasons? }（reason 为主原因，allReasons 列全部命中原因）
//     rejected   第二类本设备永久不可起，每项 { machineCode, reason, allReasons? }
//     shouldQueue  admitted.length === 0 && deferred.length > 0
//     record     能过 MachineSelectionRecordSchema 的选设备依据
// - 断言只看 admitted 的先后、deferred / rejected 里有哪些设备与原因码，不看内部打分字段。
// - 标准 1「packages/contract/src/config/ 零新增/修改」不写成常驻测试（钉死该目录内容会卡住以后合法改它的单），
//   审查时用 git diff 核对；本文件只常驻检查 work-groups/ 目录的 check:layout 文件数上限。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type Json = Record<string, unknown>;

const NOW_MS = Date.parse("2026-12-21T08:00:00.000Z");
const LIMITS = { machineMaxLoadPerCore: 1.5, machineMinAvailableMemPct: 15, machineCoresPerHeavyTask: 4 } as const;
const TEST_FILE = /\.test\.tsx?$/u;

function contractExport(name: string): unknown {
  const exported: Readonly<Record<string, unknown>> = contractNamespace;
  const value = exported[name];
  if (value === undefined) throw new Error(`@orca-board/contract 没有导出 ${name}`);
  return value;
}

function callContract(name: string, args: readonly unknown[]): unknown {
  const fn = contractExport(name);
  if (typeof fn !== "function") throw new Error(`${name} 应是函数`);
  return Reflect.apply(fn, undefined, args);
}

function recordSchema(): z.ZodType {
  const schema = contractExport("MachineSelectionRecordSchema");
  if (!(schema instanceof z.ZodType)) throw new Error("MachineSelectionRecordSchema 应是 zod schema");
  return schema;
}

/** 状态 ok 的空闲快照；loadAvg1m 按 loadPerCore × cpuCores 反推，保持字段自洽。 */
function okSnapshot(machineCode: string, overrides: Json = {}): Json {
  const cpuCores = typeof overrides["cpuCores"] === "number" ? overrides["cpuCores"] : 32;
  const loadPerCore = overrides["loadPerCore"] === undefined ? 0.2 : overrides["loadPerCore"];
  return {
    machineCode, status: "ok", cpuCores, loadPerCore,
    loadAvg1m: typeof loadPerCore === "number" ? loadPerCore * cpuCores : null,
    availableMemoryPct: 60, memoryPressure: "normal", sampledAtMs: NOW_MS, ...overrides,
  };
}

function failedSnapshot(machineCode: string, status: string): Json {
  return {
    machineCode, status, loadAvg1m: null, cpuCores: null, loadPerCore: null,
    availableMemoryPct: null, memoryPressure: "unknown", sampledAtMs: NOW_MS,
  };
}

interface MachineSpec {
  readonly code: string;
  readonly registered?: boolean;
  /** 不写 = 空闲 ok 快照；null = 没有快照。 */
  readonly snapshot?: Json | null;
  readonly heavyLoad?: number;
  readonly configOrder?: number;
  readonly overrideMaxHeavyTasks?: number;
}

interface RankScenario {
  readonly machines: readonly MachineSpec[];
  readonly effectiveHeavyWorkload?: boolean;
  readonly exemptFromLoadAdmission?: boolean;
  readonly limits?: Partial<Record<keyof typeof LIMITS, number>>;
}

function buildRankInput(scenario: RankScenario): Json {
  const { machines } = scenario;
  return {
    candidates: machines.map((machine, index) => ({
      machineCode: machine.code,
      registered: machine.registered ?? true,
      configOrder: machine.configOrder ?? index,
      ...(machine.overrideMaxHeavyTasks === undefined ? {} : { overrideMaxHeavyTasks: machine.overrideMaxHeavyTasks }),
    })),
    snapshots: new Map(machines.flatMap((machine): [string, Json][] =>
      machine.snapshot === null ? [] : [[machine.code, machine.snapshot ?? okSnapshot(machine.code)]])),
    heavyTaskLoads: new Map(machines.flatMap((machine): [string, number][] =>
      machine.heavyLoad === undefined ? [] : [[machine.code, machine.heavyLoad]])),
    effectiveHeavyWorkload: scenario.effectiveHeavyWorkload ?? true,
    exemptFromLoadAdmission: scenario.exemptFromLoadAdmission ?? false,
    limits: { ...LIMITS, ...scenario.limits },
  };
}

const SkipEntrySchema = z.object({ machineCode: z.string(), reason: z.string(), allReasons: z.array(z.string()).optional() });
const RankResultSchema = z.object({
  admitted: z.array(z.object({ machineCode: z.string(), memoryCriticalWarning: z.boolean().optional() })),
  deferred: z.array(SkipEntrySchema),
  rejected: z.array(SkipEntrySchema),
  shouldQueue: z.boolean(),
  record: z.record(z.string(), z.unknown()),
});
type RankResult = z.infer<typeof RankResultSchema>;
type SkipEntry = z.infer<typeof SkipEntrySchema>;

function rank(scenario: RankScenario): RankResult {
  return RankResultSchema.parse(callContract("rankCandidateMachines", [buildRankInput(scenario)]));
}

function admittedCodes(scenario: RankScenario): readonly string[] {
  return rank(scenario).admitted.map((entry) => entry.machineCode);
}

function reasonsOf(entries: readonly SkipEntry[], machineCode: string): readonly string[] {
  const entry = entries.find((candidate) => candidate.machineCode === machineCode);
  if (entry === undefined) throw new Error(`${machineCode} 不在列表里：${JSON.stringify(entries)}`);
  return [entry.reason, ...(entry.allReasons ?? [])];
}

function codesOf(entries: readonly { readonly machineCode: string }[]): readonly string[] {
  return entries.map((entry) => entry.machineCode).sort();
}

const VALID_RECORD: Json = {
  selectedMachineCode: "m2", queued: false, totalCandidates: 2,
  skippedByReason: { machine_load_high: 1 },
  skippedSample: [{ machineCode: "m3", reason: "machine_load_high" }],
};
const FORBIDDEN_TOP_KEYS: [string, unknown][] = [
  ["loadAvg1m", 3.2], ["loadPerCore", 0.4], ["availableMemoryPct", 55], ["memoryPressure", "normal"],
  ["hcMachineName", "studio-box"], ["host", "build-box.example.internal"], ["ip", "192.0.2.7"],
  ["repoPath", "/Users/someone/project/orca-board"], ["worktreePath", "/Users/someone/wt/orca-board-1"],
];

describe("标准 1：MachineSelectionRecordSchema 严格拒收负载数值、真实机器名与路径键", () => {
  it("标准 1 只含声明字段的记录（含排队时带 queueEntryId）能通过", () => {
    expect(recordSchema().safeParse(VALID_RECORD).success).toBe(true);
    const queued = { ...VALID_RECORD, selectedMachineCode: null, queued: true, queueEntryId: "q-1" };
    expect(recordSchema().safeParse(queued).success).toBe(true);
  });

  it.each(FORBIDDEN_TOP_KEYS)("标准 1 顶层多一个 %s 键时拒收", (key, value) => {
    expect(recordSchema().safeParse({ ...VALID_RECORD, [key]: value }).success).toBe(false);
  });

  it("标准 1 skippedSample 条目里夹带负载数值、真实机器名或路径时拒收", () => {
    for (const extra of [{ loadPerCore: 2.5 }, { availableMemoryPct: 4 }, { hcMachineName: "studio-box" }, { repoPath: "/srv/repo" }]) {
      const tampered = { ...VALID_RECORD, skippedSample: [{ machineCode: "m3", reason: "machine_load_high", ...extra }] };
      expect(recordSchema().safeParse(tampered).success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("标准 1 rankCandidateMachines 产出的 record 能过 MachineSelectionRecordSchema，且不带负载数值与机器名", () => {
    const { record } = rank({ machines: [{ code: "m2" }, { code: "m3", snapshot: okSnapshot("m3", { loadPerCore: 3 }) }] });
    expect(recordSchema().safeParse(record).success, JSON.stringify(record)).toBe(true);
    expect(record).toMatchObject({ selectedMachineCode: "m2", totalCandidates: 2, skippedByReason: { machine_load_high: 1 } });
    expect(JSON.stringify(record)).not.toMatch(/loadAvg1m|loadPerCore|availableMemoryPct|memoryPressure|hcMachineName/u);
  });

  it("标准 1 machine-selection.ts 落在 packages/contract/src/work-groups/，该目录直接放的非测试文件不超过 12 个、文件总数不超过 24 个（check:layout 上限，登记用的小文件不计）", () => {
    const files = readdirSync(join(import.meta.dirname, "."), { withFileTypes: true }).filter((entry) => entry.isFile() && !/\.part(?:\.test)?\.ts$/u.test(entry.name)).map((entry) => entry.name);
    const nonTest = files.filter((name) => !TEST_FILE.test(name));
    expect(nonTest).toContain("machine-selection.ts");
    expect(nonTest.length, nonTest.join(", ")).toBeLessThanOrEqual(12);
    expect(files.length, files.join(", ")).toBeLessThanOrEqual(24);
  });
});

describe("标准 2 ①：两台设备一忙一闲", () => {
  it("标准 2 ① 空闲设备排前（即使配置顺序在后），忙设备进 deferred，不排队", () => {
    const result = rank({ machines: [{ code: "m2", snapshot: okSnapshot("m2", { loadPerCore: 3 }) }, { code: "m3" }] });
    expect(result.admitted.map((entry) => entry.machineCode)).toEqual(["m3"]);
    expect(codesOf(result.deferred)).toEqual(["m2"]);
    expect(reasonsOf(result.deferred, "m2")).toContain("machine_load_high");
    expect(result.rejected).toEqual([]);
    expect(result.shouldQueue).toBe(false);
  });
});

const BUSY_CASES: readonly { readonly label: string; readonly reason: string; readonly spec: (code: string) => MachineSpec }[] = [
  { label: "单核负载超线", reason: "machine_load_high", spec: (code) => ({ code, snapshot: okSnapshot(code, { loadPerCore: 1.6 }) }) },
  { label: "内存压力 warn", reason: "machine_memory_pressure", spec: (code) => ({ code, snapshot: okSnapshot(code, { memoryPressure: "warn" }) }) },
  { label: "内存压力 critical", reason: "machine_memory_pressure", spec: (code) => ({ code, snapshot: okSnapshot(code, { memoryPressure: "critical" }) }) },
  { label: "可用内存低于线", reason: "machine_memory_pressure", spec: (code) => ({ code, snapshot: okSnapshot(code, { availableMemoryPct: 14 }) }) },
  { label: "重活数达上限（8 核每 4 核 1 个，已有 2 个）", reason: "machine_heavy_limit", spec: (code) => ({ code, heavyLoad: 2, snapshot: okSnapshot(code, { cpuCores: 8 }) }) },
  { label: "探测超时", reason: "machine_probe_timeout", spec: (code) => ({ code, snapshot: failedSnapshot(code, "probe_timeout") }) },
  { label: "断开（unreachable）", reason: "machine_unreachable", spec: (code) => ({ code, snapshot: failedSnapshot(code, "unreachable") }) },
  { label: "断开（没有快照）", reason: "machine_unreachable", spec: (code) => ({ code, snapshot: null }) },
];

describe("标准 2 ②：两台都忙或断开时排队", () => {
  it.each(BUSY_CASES)("标准 2 ② 两台都$label时 admitted 为空、都进 deferred、shouldQueue 为 true", ({ reason, spec }) => {
    const result = rank({ machines: [spec("m2"), spec("m3")] });
    expect(result.admitted).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(codesOf(result.deferred)).toEqual(["m2", "m3"]);
    expect(reasonsOf(result.deferred, "m2")).toContain(reason);
    expect(reasonsOf(result.deferred, "m3")).toContain(reason);
    expect(result.shouldQueue).toBe(true);
  });

  it("标准 2 ② 边界：重活数恰好达上限算忙；单核负载恰好等于线、可用内存恰好等于线不算忙", () => {
    const result = rank({
      machines: [
        { code: "m2", heavyLoad: 2, snapshot: okSnapshot("m2", { cpuCores: 8 }) },
        { code: "m3", snapshot: okSnapshot("m3", { loadPerCore: 1.5, availableMemoryPct: 15 }) },
      ],
    });
    expect(result.admitted.map((entry) => entry.machineCode)).toEqual(["m3"]);
    expect(reasonsOf(result.deferred, "m2")).toContain("machine_heavy_limit");
  });
});

describe("标准 2 ③：未注册设备进 rejected", () => {
  it("标准 2 ③ 唯一候选未注册（也没有快照）时进 rejected（machine_unregistered），不进 deferred、不排队", () => {
    const result = rank({ machines: [{ code: "m9", registered: false, snapshot: null }] });
    expect(result.admitted).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(codesOf(result.rejected)).toEqual(["m9"]);
    expect(reasonsOf(result.rejected, "m9")).toContain("machine_unregistered");
    expect(result.shouldQueue).toBe(false);
  });

  it("标准 2 ③ 未注册设备与空闲设备并存时空闲设备照常准入；与忙设备并存时只由忙设备触发排队", () => {
    const withIdle = rank({ machines: [{ code: "m9", registered: false, snapshot: null }, { code: "m2" }] });
    expect(withIdle.admitted.map((entry) => entry.machineCode)).toEqual(["m2"]);
    expect(codesOf(withIdle.rejected)).toEqual(["m9"]);
    expect(withIdle.shouldQueue).toBe(false);
    const withBusy = rank({ machines: [{ code: "m9", registered: false, snapshot: null }, { code: "m2", snapshot: okSnapshot("m2", { loadPerCore: 4 }) }] });
    expect(codesOf(withBusy.rejected)).toEqual(["m9"]);
    expect(codesOf(withBusy.deferred)).toEqual(["m2"]);
    expect(withBusy.shouldQueue).toBe(true);
  });
});

describe("标准 2 ④：多台空闲设备按 (effectiveHeavyTaskLoad, loadPerCore, memoryPressureRank, configOrder, machineCode) 升序", () => {
  it("标准 2 ④ 有效重活负载少的排前，压过单核负载与配置顺序（埋错：effectiveHeavyTaskLoad 排序反过来必红）", () => {
    const order = admittedCodes({
      machines: [
        { code: "m2", heavyLoad: 2, snapshot: okSnapshot("m2", { loadPerCore: 0.1 }) },
        { code: "m3", heavyLoad: 0, snapshot: okSnapshot("m3", { loadPerCore: 0.9 }) },
        { code: "m4", heavyLoad: 1, snapshot: okSnapshot("m4", { loadPerCore: 0.05 }) },
      ],
    });
    expect(order).toEqual(["m3", "m4", "m2"]);
  });

  it("标准 2 ④ 重活负载相同时单核负载低的排前，压过内存压力档与配置顺序，单核负载为 null 的排最后（埋错：loadPerCore 排序反过来必红）", () => {
    const order = admittedCodes({
      machines: [
        { code: "m2", snapshot: okSnapshot("m2", { loadPerCore: 0.9 }) },
        { code: "m3", snapshot: okSnapshot("m3", { loadPerCore: 0.2, memoryPressure: "unknown" }) },
        { code: "m4", snapshot: okSnapshot("m4", { loadPerCore: null }) },
        { code: "m5", snapshot: okSnapshot("m5", { loadPerCore: 0.5 }) },
      ],
    });
    expect(order).toEqual(["m3", "m5", "m2", "m4"]);
  });

  it("标准 2 ④ 前两键相同时 normal 排在 unknown 前，再按配置顺序，配置顺序也相同时按 machineCode", () => {
    const order = admittedCodes({
      machines: [
        { code: "m2", configOrder: 0, snapshot: okSnapshot("m2", { memoryPressure: "unknown" }) },
        { code: "m3", configOrder: 3 },
        { code: "m4", configOrder: 1 },
        { code: "m6", configOrder: 2 },
        { code: "m5", configOrder: 2 },
      ],
    });
    expect(order).toEqual(["m4", "m5", "m6", "m3", "m2"]);
  });
});

describe("标准 2 ⑤：resolveEffectiveMaxHeavyTasks 与按设备覆盖", () => {
  const resolveMax = (cpuCores: number, coresPerHeavyTask: number, override: number | undefined): unknown =>
    callContract("resolveEffectiveMaxHeavyTasks", [cpuCores, { ...LIMITS, machineCoresPerHeavyTask: coresPerHeavyTask }, override]);

  it("标准 2 ⑤ 按核数自适应：32 核每 4 核 1 个 → 8，向下取整且至少 1", () => {
    expect(resolveMax(32, 4, undefined)).toBe(8);
    expect(resolveMax(10, 4, undefined)).toBe(2);
    expect(resolveMax(2, 4, undefined)).toBe(1);
  });

  it("标准 2 ⑤ machineCoresPerHeavyTask = 0 时返回 null（不限），不做除以零", () => {
    expect(resolveMax(32, 0, undefined)).toBeNull();
  });

  it("标准 2 ⑤ 按设备覆盖：0 表示不限（null），正整数直接用且优先于按核数推算", () => {
    expect(resolveMax(32, 4, 0)).toBeNull();
    expect(resolveMax(32, 4, 3)).toBe(3);
    expect(resolveMax(32, 0, 3)).toBe(3);
  });

  it("标准 2 ⑤ rankCandidateMachines 照覆盖值拦重活：覆盖 1 且已有 1 个判 machine_heavy_limit，覆盖 0 或每核数为 0 时不拦", () => {
    const result = rank({
      machines: [
        { code: "m2", heavyLoad: 1, overrideMaxHeavyTasks: 1 },
        { code: "m3", heavyLoad: 50, overrideMaxHeavyTasks: 0 },
      ],
    });
    expect(result.admitted.map((entry) => entry.machineCode)).toEqual(["m3"]);
    expect(reasonsOf(result.deferred, "m2")).toContain("machine_heavy_limit");
    expect(admittedCodes({ machines: [{ code: "m2", heavyLoad: 100 }], limits: { machineCoresPerHeavyTask: 0 } })).toEqual(["m2"]);
  });
});

describe("标准 2 ⑥：exemptFromLoadAdmission 豁免", () => {
  const overloaded: MachineSpec = {
    code: "m2", heavyLoad: 4,
    snapshot: okSnapshot("m2", { cpuCores: 8, loadPerCore: 5, availableMemoryPct: 3, memoryPressure: "critical" }),
  };
  const hotButNormalMemory: MachineSpec = { code: "m3", snapshot: okSnapshot("m3", { loadPerCore: 4 }) };

  it("标准 2 ⑥ 豁免时高负载、critical 内存、重活满仍可准入并标 memoryCriticalWarning = true，非 critical 的不标", () => {
    const result = rank({ machines: [overloaded, hotButNormalMemory], exemptFromLoadAdmission: true });
    expect(codesOf(result.admitted)).toEqual(["m2", "m3"]);
    expect(result.admitted.find((entry) => entry.machineCode === "m2")?.memoryCriticalWarning).toBe(true);
    expect(result.admitted.find((entry) => entry.machineCode === "m3")?.memoryCriticalWarning ?? false).toBe(false);
    expect(result.deferred).toEqual([]);
    expect(result.shouldQueue).toBe(false);
  });

  it("标准 2 ⑥ 对照：同样两台不豁免时都进 deferred 并排队", () => {
    const result = rank({ machines: [overloaded, hotButNormalMemory], exemptFromLoadAdmission: false });
    expect(result.admitted).toEqual([]);
    expect(codesOf(result.deferred)).toEqual(["m2", "m3"]);
    expect(result.shouldQueue).toBe(true);
  });
});
