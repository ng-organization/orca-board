// #1099 验收测试（标准 3 MachineLoadService：10 秒缓存、bypassCache、单飞、离线、超时、错误剥离 stderr）。
// 被测模块 apps/server/src/service/machine-load-service.ts 工人动手前还不存在，按拼接出来的路径在运行时加载
// （没有功能代码时 typecheck / lint 照过、vitest 必红）。约定（照此实现，测试一字不改应全绿）：
//   new MachineLoadService(deps)
//     deps.execOnMachine(machineName: string, argv: readonly string[], timeoutSeconds: number)
//       → Promise<HerdrExecResult>（code、stdout / stderr 为 Buffer、timed_out 为 boolean 等；测试替身用共享夹具 fakeHcExecResult 构造）
//       （测试替身也接受 RemoteExecParams 单对象 { machineName, argv, timeoutSeconds, ... } 的调用法）
//     deps.nowMs: () => number          注入时钟，缓存年龄与 sampledAtMs 都按它算
//     deps.logger?: ServerLogger
//     本机探测依赖（os.loadavg / os.cpus / 内存探针）可选、有默认值；本文件只走远端分支（isLocal: false）。
//   service.probeMachine(target, options?) → Promise<MachineLoadSnapshot>
//     target = { machineCode: MachineCode; machineName: string; isLocal: boolean; connected: boolean }
//     options = { bypassCache?: boolean }
// 远端脚本整体 stdout 的格式由实现自定：测试替身收到 argv 后在本机真跑一次（argv[0] 带其余参数，3 秒超时），
// 把本机真实 stdout 当远端输出回放。所以远端脚本必须在真实 macOS（本机）与 Linux（CI 的 ubuntu）上都跑出可解析的输出。
import { execFile } from "node:child_process";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";

const SERVICE_MODULE = ["./", "machine-load-service", ".ts"].join("");
const T0 = 1_766_300_000_000;
interface ProbeTarget { readonly machineCode: string; readonly machineName: string; readonly isLocal: boolean; readonly connected: boolean }
const REMOTE_TARGET: ProbeTarget = { machineCode: "m2", machineName: "fake-remote-box", isLocal: false, connected: true };
const SECRETS = ["alice.secret@example.com", "/Users/alice-secret", "bob.secret@example.org", "/home/bob-secret"] as const;

interface ExecCall { readonly machineName: string; readonly argv: readonly string[]; readonly timeoutSeconds: number }
interface ExecReply { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }

const ExecCallSchema = z.object({ machineName: z.string(), argv: z.array(z.string()).min(1), timeoutSeconds: z.number() });
const SnapshotSchema = z.object({ machineCode: z.string(), status: z.string(), sampledAtMs: z.number() }).loose();
const OkSnapshotSchema = z.object({
  machineCode: z.string(), status: z.literal("ok"), sampledAtMs: z.number(),
  loadAvg1m: z.number(), cpuCores: z.number(), loadPerCore: z.number(), availableMemoryPct: z.number(), memoryPressure: z.string(),
});
type Snapshot = z.infer<typeof SnapshotSchema>;

const realRuns = new Map<string, Promise<ExecReply>>();

function runForReal(argv: readonly string[]): Promise<ExecReply> {
  const key = JSON.stringify(argv);
  const cached = realRuns.get(key);
  if (cached !== undefined) return cached;
  const [command = "sh", ...args] = argv;
  const run = new Promise<ExecReply>((resolve) => {
    execFile(command, args, { timeout: 3_000, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr, timedOut: error?.killed === true });
    });
  });
  realRuns.set(key, run);
  return run;
}

function readExecCall(args: readonly unknown[]): ExecCall {
  const [first, argv, timeoutSeconds] = args;
  if (typeof first === "object" && first !== null) return ExecCallSchema.parse(first);
  return ExecCallSchema.parse({ machineName: first, argv, timeoutSeconds });
}

interface Harness {
  readonly calls: ExecCall[];
  readonly logLines: string[];
  setNow(ms: number): void;
  probe(target?: Partial<ProbeTarget>, options?: { readonly bypassCache?: boolean }): Promise<Snapshot>;
}

function recordingLogger(lines: string[]): ServerLogger {
  const record = (level: string) => (event: string, fields?: unknown): void => {
    lines.push(`${level} ${event} ${inspect(fields, { depth: 12 })}`);
  };
  return { ...createNoopLogger(), operation: record("operation"), debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") };
}

async function createHarness(reply: (call: ExecCall) => Promise<ExecReply>): Promise<Harness> {
  const mod: unknown = await import(/* @vite-ignore */ SERVICE_MODULE);
  const ServiceClass: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "MachineLoadService") : undefined;
  if (typeof ServiceClass !== "function") throw new Error("machine-load-service.ts 没有导出 MachineLoadService");
  const calls: ExecCall[] = [];
  const logLines: string[] = [];
  let now = T0;
  const execOnMachine = async (...args: unknown[]): Promise<unknown> => {
    const call = readExecCall(args);
    calls.push(call);
    const out = await reply(call);
    return fakeHcExecResult({ code: out.code, stdout: out.stdout, stderr: out.stderr, timedOut: out.timedOut });
  };
  const service: unknown = Reflect.construct(ServiceClass, [{ execOnMachine, nowMs: () => now, logger: recordingLogger(logLines) }]);
  const probeMachine: unknown = typeof service === "object" && service !== null ? Reflect.get(service, "probeMachine") : undefined;
  if (typeof probeMachine !== "function") throw new Error("MachineLoadService 没有 probeMachine 方法");
  return {
    calls, logLines,
    setNow: (ms) => { now = ms; },
    probe: async (target = {}, options) => {
      const args = options === undefined ? [{ ...REMOTE_TARGET, ...target }] : [{ ...REMOTE_TARGET, ...target }, options];
      const raw: unknown = await Reflect.apply(probeMachine, service, args);
      return SnapshotSchema.parse(raw);
    },
  };
}

const realReply = (call: ExecCall): Promise<ExecReply> => runForReal(call.argv);
const fixedReply = (out: ExecReply) => (): Promise<ExecReply> => Promise.resolve(out);

describe("标准 3：远端探测与 10 秒缓存", () => {
  it("标准 3 远端探测把真实脚本输出解析成 ok 快照，按 machineName 调 execOnMachine 一次", async () => {
    const harness = await createHarness(realReply);
    const snapshot = OkSnapshotSchema.parse(await harness.probe());
    expect(snapshot.machineCode).toBe("m2");
    expect(snapshot.sampledAtMs).toBe(T0);
    expect(Number.isInteger(snapshot.cpuCores) && snapshot.cpuCores > 0).toBe(true);
    expect(snapshot.loadAvg1m).toBeGreaterThanOrEqual(0);
    expect(snapshot.loadPerCore).toBeCloseTo(snapshot.loadAvg1m / snapshot.cpuCores, 1);
    expect(snapshot.availableMemoryPct).toBeGreaterThanOrEqual(0);
    expect(snapshot.availableMemoryPct).toBeLessThanOrEqual(100);
    expect(["normal", "warn", "critical", "unknown"]).toContain(snapshot.memoryPressure);
    expect(harness.calls.map((call) => call.machineName)).toEqual(["fake-remote-box"]);
  });

  it("标准 3 10 秒 TTL 内复用缓存（9.999 秒不重探），超过 10 秒自动重探", async () => {
    const harness = await createHarness(realReply);
    expect((await harness.probe()).sampledAtMs).toBe(T0);
    harness.setNow(T0 + 9_999);
    expect((await harness.probe()).sampledAtMs).toBe(T0);
    expect(harness.calls).toHaveLength(1);
    harness.setNow(T0 + 10_001);
    expect((await harness.probe()).sampledAtMs).toBe(T0 + 10_001);
    expect(harness.calls).toHaveLength(2);
  });

  it("标准 3 bypassCache: true 绕过未过期缓存立即重探，之后不带它时复用新缓存", async () => {
    const harness = await createHarness(realReply);
    await harness.probe();
    harness.setNow(T0 + 1_000);
    expect((await harness.probe({}, { bypassCache: true })).sampledAtMs).toBe(T0 + 1_000);
    expect(harness.calls).toHaveLength(2);
    harness.setNow(T0 + 2_000);
    expect((await harness.probe()).sampledAtMs).toBe(T0 + 1_000);
    expect(harness.calls).toHaveLength(2);
  });

  it("标准 3 同一台设备并发 3 次探测共享在途结果只打 1 次远端命令，另一台设备单独探测", async () => {
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const harness = await createHarness(async (call) => { await gate; return runForReal(call.argv); });
    const pending = Promise.all([
      harness.probe(), harness.probe(), harness.probe(),
      harness.probe({ machineCode: "m3", machineName: "fake-remote-other" }),
    ]);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    openGate();
    const [first, second, third, other] = await pending;
    expect([first.status, second.status, third.status, other.status]).toEqual(["ok", "ok", "ok", "ok"]);
    expect(harness.calls.map((call) => call.machineName).sort()).toEqual(["fake-remote-box", "fake-remote-other"]);
  });
});

describe("标准 3：离线、超时与错误不泄露", () => {
  const consoleLines: string[] = [];
  beforeEach(() => {
    consoleLines.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleLines.push(inspect(args, { depth: 12 })); });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("标准 3 设备离线（connected: false）直接返回 unreachable，不发远端命令", async () => {
    const harness = await createHarness(realReply);
    expect((await harness.probe({ connected: false })).status).toBe("unreachable");
    expect(harness.calls).toHaveLength(0);
  });

  it("标准 3 远端探测超时（timed_out 为 true）返回 probe_timeout", async () => {
    const harness = await createHarness(fixedReply({ code: null, stdout: "", stderr: "", timedOut: true }));
    expect((await harness.probe()).status).toBe("probe_timeout");
  });

  it.each([
    { label: "非零退出", out: { code: 1, stdout: "", stderr: "sysctl: denied for alice.secret@example.com in /Users/alice-secret/.ssh\n", timedOut: false } },
    { label: "输出无法解析", out: { code: 0, stdout: "not a load probe output\n", stderr: "warn: /home/bob-secret/.config bob.secret@example.org\n", timedOut: false } },
  ])("标准 3 $label 时返回 probe_failed，原始 stderr 里的假邮箱与家目录不出现在返回值和日志里", async ({ out }) => {
    const harness = await createHarness(fixedReply(out));
    const snapshot = await harness.probe();
    expect(snapshot.status).toBe("probe_failed");
    const visible = [JSON.stringify(snapshot), ...harness.logLines, ...consoleLines].join("\n");
    for (const secret of SECRETS) expect(visible).not.toContain(secret);
  });
});
