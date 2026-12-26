// 验收（#1521）：hc 连接这一层失败时，日志只写哪一步和原因码，不写原文。这份管不起子进程就造得出的失败。
// 日志是真文件；另外记下交给日志的原始参数，免得「清洗洗掉了」被当成「没写」。邮箱、用户名、路径全是编的。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { DescribedError, atStep, failureReason } from "./failure-code.ts";
import { createHerdrClient } from "./herdr-client.ts";
import { HerdrRpcError, type HerdrConnection, type HerdrConnectionOptions } from "./herdr-connection.ts";
import { HerdrFramedClient } from "./herdr-framed-client.ts";
import { HERDR_FRAME_DATA, encodeHerdrFrame } from "./herdr-framed-protocol.ts";
import { HerdrEventDispatcher, type HerdrEventDispatcherDeps } from "./herdr-notifications.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import { createFileLogger, type ServerLogger } from "./logger.ts";

// JSON 解析报错只带开头十来个字，认得出的那段要放最前面。
const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml 编译第 3 个模块";
const TRACES = ["raw-text", "raw-owner", "private/", "编译第"];
const LIMITS = { maxDiagnosticFileBytes: 1e6, maxDiagnosticFiles: 2, maxOperationFileBytes: 1e6, maxOperationFiles: 2, maxUsageFileBytes: 1e6, maxUsageFiles: 2, ringBufferSize: 50 };
const EntrySchema = z.object({ event: z.string(), fields: z.record(z.string(), z.unknown()).default({}) });
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

interface Log {
  readonly logger: ServerLogger;
  /** 某个事件落进文件的每一条；先写一次告警，把攒在内存里的调试日志逼出来。 */
  readonly landed: (event: string) => readonly Readonly<Record<string, unknown>>[];
  /** 文件里、交给日志的参数里，找得到的原文片段。 */
  readonly traces: () => readonly string[];
}

function openLog(): Log {
  const logDir = mkdtempSync(join(tmpdir(), "orca-raw-errors-"));
  cleanups.push(() => { rmSync(logDir, { recursive: true, force: true }); });
  const logger = createFileLogger({ logDir, ...LIMITS });
  const handedOver: string[] = [];
  for (const level of ["debug", "info", "warn", "error"] satisfies (keyof ServerLogger)[]) {
    const write = logger[level].bind(logger);
    vi.spyOn(logger, level).mockImplementation((event: string, fields?: Readonly<Record<string, unknown>>) => {
      handedOver.push(inspect(fields, { depth: 8 }));
      write(event, fields);
    });
  }
  const read = (): string => { logger.warn("test_flush"); return readFileSync(join(logDir, "diagnostic.jsonl"), "utf8"); };
  return {
    logger,
    landed: (event) => read().trim().split("\n").map((line) => parseJson(line, EntrySchema)).filter((entry) => entry.event === event).map((entry) => entry.fields),
    traces: () => { const all = read() + handedOver.join("\n"); return TRACES.filter((trace) => all.includes(trace)); },
  };
}

type Answer = (method: string) => unknown;
const HEALTHY: Readonly<Record<string, unknown>> = {
  "events.subscribe": { seq: 1, terminals: [] },
  "terminal.list": { terminals: [], hidden_finished: 0, machines: [] },
  hello: { core: { id: "local-core", name: "local-host" } },
};
const failing = (method: string, err: Error): Answer => (asked) => { if (asked === method) throw err; return HEALTHY[asked]; };

interface ClientRun { readonly client: HerdrClientPort; readonly opened: HerdrConnectionOptions[]; readonly states: boolean[]; readonly started: Promise<void> }

function startClient(logger: ServerLogger, answer: Answer, timing: { readonly initial: number; readonly max: number; readonly heartbeat: number }): ClientRun {
  const opened: HerdrConnectionOptions[] = [];
  const states: boolean[] = [];
  const openConnection = (options: HerdrConnectionOptions): HerdrConnection => {
    opened.push(options);
    let closed = false;
    return {
      call: async (...[method, , schema]) => schema.parse(await Promise.resolve(method).then(answer)),
      isClosed: () => closed,
      close: () => { closed = true; return Promise.resolve(); },
    };
  };
  const client = createHerdrClient({ bin: "fake-hc", logger, openConnection, reconnectInitialMs: timing.initial, reconnectMaxMs: timing.max, heartbeatTimeoutMs: timing.heartbeat });
  cleanups.push(() => client.close());
  const started = client.start({ onSnapshot: () => Promise.resolve(), onEvent: () => Promise.resolve(), onConnectionState: (up) => { states.push(up); } });
  return { client, opened, states, started };
}

const CALM = { initial: 60_000, max: 60_000, heartbeat: 60_000 };
const dispatcher = (logger: ServerLogger, over: Partial<HerdrEventDispatcherDeps> = {}): HerdrEventDispatcher =>
  new HerdrEventDispatcher({ logger, isStale: () => false, getHandlers: () => null, listMachines: () => Promise.resolve([]), onActivity: () => undefined, ...over });

interface Framed { readonly client: HerdrFramedClient; readonly closed: string[]; readonly say: (chunk: Buffer | string) => void }

function openFramed(logger: ServerLogger, closeTransport: () => Promise<void> = () => Promise.resolve()): Framed {
  const closed: string[] = [];
  let say: (chunk: Buffer) => void = () => undefined;
  const client = new HerdrFramedClient({
    openTransport: (callbacks) => { say = callbacks.onStdout; return { write: () => undefined, close: closeTransport }; },
    createRpcError: (code, message, data) => new HerdrRpcError(code, message, data),
    assertMethodAllowed: () => undefined, logger, onClose: (reason) => { closed.push(reason); },
  });
  cleanups.push(() => client.close());
  return { client, closed, say: (chunk) => { say(Buffer.from(chunk)); } };
}

const HELLO_OK = '{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n';
const helloError = (kind: string): string => `${JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32001, message: RAW, data: { kind } } })}\n`;
const coded = (kind: string): Error => new HerdrRpcError(-32000, RAW, { kind });
const plain = (): Error => new Error(RAW);

interface Case { readonly title: string; readonly event: string; readonly reason: string; readonly fail: (logger: ServerLogger) => unknown }
const CASES: readonly Case[] = [
  { title: "第一次连不上，认得出的原因", event: "herdr_initial_connect_failed", reason: "io", fail: (logger) => startClient(logger, failing("events.subscribe", coded("io")), CALM) },
  { title: "第一次连不上，认不出的原因", event: "herdr_initial_connect_failed", reason: "call_failed", fail: (logger) => startClient(logger, failing("events.subscribe", plain()), CALM) },
  { title: "第一次连不上，原因码那一格里也是原文", event: "herdr_initial_connect_failed", reason: "call_failed", fail: (logger) => startClient(logger, failing("events.subscribe", coded(RAW)), CALM) },
  { title: "重连失败，认得出的原因", event: "herdr_reconnect_failed", reason: "unavailable", fail: (logger) => startClient(logger, failing("terminal.list", coded("unavailable")), { ...CALM, initial: 1 }) },
  { title: "重连失败，认不出的原因", event: "herdr_reconnect_failed", reason: "call_failed", fail: (logger) => startClient(logger, failing("terminal.list", plain()), { ...CALM, initial: 1 }) },
  { title: "问版本失败，认得出的原因", event: "herdr_hello_unavailable", reason: "timeout", fail: (logger) => startClient(logger, failing("hello", Object.assign(plain(), { code: "timeout" })), CALM) },
  { title: "问版本失败，认不出的原因", event: "herdr_hello_unavailable", reason: "call_failed", fail: (logger) => startClient(logger, failing("hello", plain()), CALM) },
  {
    title: "派发事件失败", event: "herdr_dispatch_failed", reason: "ENOSPC",
    fail: (logger) => dispatcher(logger).enqueue(1, "status", () => { throw Object.assign(plain(), { code: "ENOSPC" }); }),
  },
  {
    title: "派发失败后连记日志也失败", event: "herdr_dispatch_unhandled", reason: "call_failed",
    fail: (logger) => {
      vi.spyOn(logger, "error").mockImplementationOnce(() => { throw plain(); });
      dispatcher(logger, { getHandlers: () => { throw plain(); } }).handleNotification({ method: "event", params: { seq: 2, type: "status", data: {} } }, 1);
    },
  },
  {
    title: "补漏时列机器失败", event: "herdr_missed_machine_list_failed", reason: "machine_offline",
    fail: (logger) => { dispatcher(logger, { listMachines: () => Promise.reject(coded("machine_offline")) }).handleNotification({ method: "missed", params: { seq: 2, terminals: [] } }, 1); },
  },
  {
    // 解析报错会带上出错的键名，原文放在标签名里。
    title: "补漏通知解析失败", event: "herdr_missed_invalid", reason: "call_failed",
    fail: (logger) => { dispatcher(logger).handleNotification({ method: "missed", params: { seq: 2, terminals: [{ address: "t1", cwd: "/", state: "live", labels: { [RAW]: 5 } }] } }, 1); },
  },
  {
    // 这种通知的格式里没有能带出原文的键名，解析报错本身不含原文；这里盯的是照样写原因码、不写报错全文。
    title: "事件通知解析失败", event: "herdr_event_invalid", reason: "call_failed",
    fail: (logger) => { dispatcher(logger).handleNotification({ method: "event", params: { seq: RAW, type: 5 } }, 1); },
  },
  { title: "看终端的连接握手被拒", event: "herdr_framed_hello_failed", reason: "refused", fail: (logger) => { openFramed(logger).say(helloError("refused")); } },
  { title: "看终端的连接握手答的不是 JSON", event: "herdr_framed_hello_failed", reason: "call_failed", fail: (logger) => { openFramed(logger).say(`${RAW}\n`); } },
  {
    title: "看终端的连接关不掉", event: "herdr_framed_transport_close_failed", reason: "EPIPE",
    fail: (logger) => openFramed(logger, () => Promise.reject(Object.assign(plain(), { code: "EPIPE" }))).client.close(),
  },
  {
    title: "看终端的控制消息解析失败", event: "herdr_framed_control_parse_failed", reason: "call_failed",
    fail: (logger) => { const framed = openFramed(logger); framed.say(HELLO_OK); framed.say(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(RAW))); },
  },
];

it.each(CASES)("标准 1、2：$title（$event）写明原因码 $reason，不带原文", async ({ event, reason, fail }) => {
  const log = openLog();
  await fail(log.logger);
  await vi.waitFor(() => { expect(log.landed(event), "这条日志真的写进了文件").not.toEqual([]); }, { timeout: 2_000, interval: 5 });
  expect(log.landed(event)[0]).toMatchObject({ reason });
  expect(log.traces()).toEqual([]);
});

it("标准 3、4、5：连不上时重连排期写我们自己的话，间隔翻倍到上限，每次到点才重连", async () => {
  vi.useFakeTimers();
  const log = openLog();
  const run = startClient(log.logger, failing("events.subscribe", plain()), { initial: 100, max: 250, heartbeat: 60_000 });
  await run.started;
  const attempts = (): number => run.opened.filter(({ label }) => label === "events").length;
  const seen: number[] = [attempts()];
  for (const delay of [100, 200, 250, 250]) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    seen.push(attempts());
    await vi.advanceTimersByTimeAsync(1);
    seen.push(attempts());
  }
  expect(seen).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5]);
  expect(log.landed("herdr_reconnect_scheduled")).toEqual([
    { reason: "initial_connect_failed", delayMs: 100 },
    ...[200, 250, 250, 250].map((delayMs) => ({ reason: "connect_failed", delayMs })),
  ]);
  expect(run.states).toEqual([]);
});

it("标准 4、5：心跳超时照旧写明，到点才算断；连上过一次，再断就从起始间隔重连", async () => {
  vi.useFakeTimers();
  const log = openLog();
  // 头一次连不上，间隔涨到 200；第二次连上，间隔该退回 100。
  const subscribe = vi.fn((): unknown => HEALTHY["events.subscribe"]).mockImplementationOnce(() => { throw plain(); });
  const run = startClient(log.logger, (method) => (method === "events.subscribe" ? subscribe() : HEALTHY[method]), { initial: 100, max: 250, heartbeat: 500 });
  await run.started;
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(499);
  expect([run.client.isConnected(), log.landed("herdr_events_heartbeat_timeout")]).toEqual([true, []]);
  await vi.advanceTimersByTimeAsync(1);
  expect(run.client.isConnected()).toBe(false);
  expect(log.landed("herdr_events_heartbeat_timeout")).toEqual([{ timeoutMs: 500 }]);
  expect(log.landed("herdr_reconnect_scheduled")).toEqual([{ reason: "initial_connect_failed", delayMs: 100 }, { reason: "heartbeat_timeout", delayMs: 100 }]);
  await vi.advanceTimersByTimeAsync(100);
  expect(run.states).toEqual([true, false, true]);
});

it.each([
  { title: "我们自己关的", end: (framed: Framed) => framed.client.close(), reason: "caller_closed", says: /caller_closed|closed by caller|stopped/u },
  { title: "握手一直没回", end: () => vi.advanceTimersByTimeAsync(10_000), reason: "hello_timeout", says: /timeout/u },
])("标准 3、4：看终端的连接断在握手前，$title，往上传的原因和日志里照旧看得到", async ({ end, reason, says }) => {
  vi.useFakeTimers();
  const log = openLog();
  const framed = openFramed(log.logger);
  await end(framed);
  expect(framed.closed).toEqual([reason]);
  expect(JSON.stringify(log.landed("herdr_framed_hello_failed"))).toMatch(says);
});

it("标准 5：调用方收到的错误类型和错误码不变", async () => {
  const { logger } = openLog();
  const refused = openFramed(logger);
  const attach = refused.client.attach({ terminal: "t1" });
  const attachFails = expect(attach).rejects.toMatchObject({ name: "HerdrRpcError", code: -32001, data: { kind: "refused" } });
  refused.say(helloError("refused"));
  await attachFails;
  expect(refused.closed).toEqual(["hello_error"]);

  const garbled = openFramed(logger);
  const garbledFails = expect(garbled.client.attach({ terminal: "t1" })).rejects.toBeInstanceOf(SyntaxError);
  garbled.say(`${RAW}\n`);
  await garbledFails;
  expect(garbled.closed).toEqual(["hello_parse_error"]);

  const failure = coded("io");
  const { client, started } = startClient(logger, failing("terminal.list", failure), CALM);
  await started;
  await expect(client.listTerminals()).rejects.toBe(failure);
});

it("failureReason 和 atStep 只放行 DescribedError 原文，其余只留步骤名与原因码", async () => {
  expect(failureReason(new DescribedError("safe step detail"))).toBe("safe step detail");
  expect(failureReason(plain())).toBe("call_failed");
  expect(failureReason(Object.assign(plain(), { code: "ENOENT" }))).toBe("ENOENT");

  await expect(
    atStep("probe_step", () => Promise.reject(Object.assign(plain(), { code: "EPIPE" }))),
  ).rejects.toMatchObject({ name: "Error", message: "probe_step failed: EPIPE" });
  await expect(
    atStep("probe_step", () => Promise.reject(new DescribedError("safe inner"))),
  ).rejects.toMatchObject({ message: "safe inner" });
  const caught = await atStep("probe_step", () => Promise.reject(plain())).catch((err: unknown) => err);
  expect(caught).toBeInstanceOf(DescribedError);
  expect(String(caught)).not.toContain("raw-text");
});
