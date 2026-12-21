// #1099 验收测试（标准 3 解析器）：macOS / Linux 设备负载探测输出解析。
// 被测模块 apps/server/src/service/machine-load-service.ts 工人动手前还不存在，按拼接出来的路径在运行时加载
// （没有功能代码时 typecheck / lint 照过、vitest 必红）。约定的导出（照此实现，测试一字不改应全绿）：
//   parseMacOsLoadProbeOutput(stdout: string) → MachineLoadProbeMetrics
//     stdout = 下面 4 条命令的原样输出按顺序直接拼接（每条一行，不加分隔行，不含 uname 那一行）：
//       sysctl -n vm.loadavg                           形如 "{ 1.23 1.45 1.67 }"，取第 1 个数作 loadAvg1m
//       sysctl -n hw.ncpu                              cpuCores
//       sysctl -n kern.memorystatus_level              可用内存百分比 0..100，原样作 availableMemoryPct
//       sysctl -n kern.memorystatus_vm_pressure_level  1 → normal、2 → warn、4 → critical、其他 → unknown
//   parseLinuxLoadProbeOutput(stdout: string) → MachineLoadProbeMetrics
//     stdout = 按顺序直接拼接：cat /proc/loadavg（取第 1 列）、nproc、cat /proc/meminfo（整份）、
//       cat /proc/pressure/memory（整份 some / full 两行；没有 PSI 时这一段整个缺失）
//     availableMemoryPct = MemAvailable / MemTotal * 100（不得用 MemFree）；
//     PSI：some avg10 >= 50 或 full avg10 >= 10 → critical；否则 some avg10 >= 20 → warn；否则 normal；
//     没有 PSI 时 memoryPressure 为 normal 或 unknown（不得是 warn / critical）。
//   MachineLoadProbeMetrics 至少含 { loadAvg1m, cpuCores, loadPerCore（= loadAvg1m / cpuCores）, availableMemoryPct, memoryPressure }，
//     可另带别的字段；可同步返回，也可返回 Promise。小数允许实现四舍五入到 2 位。
// 远端脚本整体 stdout 怎么分段交给这两个解析器由实现自定（见 machine-load-service-1099.integration.test.ts 文件头）。
import { describe, expect, it } from "vitest";
import { z } from "zod";

const SERVICE_MODULE = ["./", "machine-load-service", ".ts"].join("");

const MetricsSchema = z.object({
  loadAvg1m: z.number().nullable(),
  cpuCores: z.number().nullable(),
  loadPerCore: z.number().nullable(),
  availableMemoryPct: z.number().nullable(),
  memoryPressure: z.string(),
});
type Metrics = z.infer<typeof MetricsSchema>;

async function parseWith(exportName: string, stdout: string): Promise<Metrics> {
  const mod: unknown = await import(/* @vite-ignore */ SERVICE_MODULE);
  const parse: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, exportName) : undefined;
  if (typeof parse !== "function") throw new Error(`machine-load-service.ts 没有导出 ${exportName}`);
  const raw: unknown = await Reflect.apply(parse, undefined, [stdout]);
  return MetricsSchema.parse(raw);
}

function expectNumber(actual: number | null, expected: number): void {
  expect(actual).not.toBeNull();
  expect(actual ?? Number.NaN).toBeCloseTo(expected, 2);
}

const macOutput = (loadavg: string, ncpu: string, level: string, pressure: string): string =>
  [loadavg, ncpu, level, pressure].map((line) => `${line}\n`).join("");

describe("标准 3：macOS 真实输出格式解析", () => {
  it("标准 3 macOS vm.loadavg 括号格式 { 1.23 1.45 1.67 } 取第 1 个数，配 hw.ncpu 算单核负载，memorystatus_level 原样作可用内存百分比", async () => {
    const metrics = await parseWith("parseMacOsLoadProbeOutput", macOutput("{ 1.23 1.45 1.67 }", "8", "42", "1"));
    expectNumber(metrics.loadAvg1m, 1.23);
    expect(metrics.cpuCores).toBe(8);
    expectNumber(metrics.loadPerCore, 1.23 / 8);
    expectNumber(metrics.availableMemoryPct, 42);
    expect(metrics.memoryPressure).toBe("normal");
  });

  it("标准 3 macOS 本机实采样例（18 核、{ 5.84 6.07 6.29 }、可用 86%）照样解析", async () => {
    const metrics = await parseWith("parseMacOsLoadProbeOutput", macOutput("{ 5.84 6.07 6.29 }", "18", "86", "1"));
    expectNumber(metrics.loadAvg1m, 5.84);
    expect(metrics.cpuCores).toBe(18);
    expectNumber(metrics.loadPerCore, 5.84 / 18);
    expectNumber(metrics.availableMemoryPct, 86);
  });

  it.each([
    ["1", "normal"],
    ["2", "warn"],
    ["4", "critical"],
  ])("标准 3 macOS kern.memorystatus_vm_pressure_level = %s → %s", async (level, expected) => {
    const metrics = await parseWith("parseMacOsLoadProbeOutput", macOutput("{ 0.50 0.40 0.30 }", "10", "55", level));
    expect(metrics.memoryPressure).toBe(expected);
  });
});

const MEMINFO = [
  "MemTotal:       16000000 kB",
  "MemFree:          800000 kB",
  "MemAvailable:    4000000 kB",
  "Buffers:          123456 kB",
  "Cached:          2345678 kB",
  "SwapCached:            0 kB",
  "SwapTotal:       2097148 kB",
  "SwapFree:        2097148 kB",
].join("\n");

function linuxOutput(psi: readonly [some: string, full: string] | null): string {
  const lines = ["0.56 0.58 0.59 1/1234 56789", "8", MEMINFO];
  if (psi !== null) {
    lines.push(`some avg10=${psi[0]} avg60=1.00 avg300=0.50 total=123456`, `full avg10=${psi[1]} avg60=0.20 avg300=0.10 total=45678`);
  }
  return `${lines.join("\n")}\n`;
}

describe("标准 3：Linux 输出格式解析", () => {
  it("标准 3 Linux /proc/loadavg 取第 1 列、nproc 作核数，可用内存按 MemAvailable / MemTotal（25%）而不是 MemFree（5%）", async () => {
    const metrics = await parseWith("parseLinuxLoadProbeOutput", linuxOutput(["1.00", "0.00"]));
    expectNumber(metrics.loadAvg1m, 0.56);
    expect(metrics.cpuCores).toBe(8);
    expectNumber(metrics.loadPerCore, 0.56 / 8);
    expectNumber(metrics.availableMemoryPct, 25);
  });

  it.each([
    { some: "12.34", full: "1.00", expected: "normal" },
    { some: "19.99", full: "9.99", expected: "normal" },
    { some: "20.00", full: "0.00", expected: "warn" },
    { some: "49.99", full: "9.99", expected: "warn" },
    { some: "50.00", full: "0.00", expected: "critical" },
    { some: "5.00", full: "10.00", expected: "critical" },
  ])("标准 3 Linux /proc/pressure/memory some avg10=$some、full avg10=$full → $expected", async ({ some, full, expected }) => {
    const metrics = await parseWith("parseLinuxLoadProbeOutput", linuxOutput([some, full]));
    expect(metrics.memoryPressure).toBe(expected);
  });

  it("标准 3 Linux 没有 /proc/pressure/memory 时照样解析，内存压力只给 normal 或 unknown", async () => {
    const metrics = await parseWith("parseLinuxLoadProbeOutput", linuxOutput(null));
    expectNumber(metrics.loadAvg1m, 0.56);
    expect(metrics.cpuCores).toBe(8);
    expectNumber(metrics.availableMemoryPct, 25);
    expect(["normal", "unknown"]).toContain(metrics.memoryPressure);
  });
});
