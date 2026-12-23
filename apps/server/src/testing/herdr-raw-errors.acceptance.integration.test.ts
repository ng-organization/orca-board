// 验收（#1521）：hc 连接这一层失败时，日志只写哪一步和原因码，不写原文。这份走真进程、真连接、真日志文件，只有 hc 是假的。
// 邮箱、用户名、路径全是编的。不起子进程就造得出的失败在 `../adapters/herdr-raw-errors.acceptance.test.ts`。
import { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHerdrClient } from "../adapters/herdr-client.ts";
import { createHerdrProcessScope } from "../adapters/herdr-process-scope.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createFileLogger, type ServerLogger } from "../adapters/logger.ts";

const RAW = "raw-text raw-owner@example.com /home/raw-owner/private/notes.toml 编译第 3 个模块";
const TRACES = ["raw-text", "raw-owner", "private/", "编译第"];
const LIMITS = { maxDiagnosticFileBytes: 1e6, maxDiagnosticFiles: 2, maxOperationFileBytes: 1e6, maxOperationFiles: 2, maxUsageFileBytes: 1e6, maxUsageFiles: 2, ringBufferSize: 50 };
const SETTLE = { timeout: 4_000, interval: 10 };
const HANG = ["cat >/dev/null"];
const tracesIn = (text: string): readonly string[] => TRACES.filter((trace) => text.includes(trace));
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Bench {
  readonly bin: string;
  readonly logger: ServerLogger;
  readonly client: HerdrClientPort;
  readonly start: () => Promise<void>;
  /** 某个事件落进文件的那几行；先写一次告警，把攒在内存里的调试日志逼出来。 */
  readonly landed: (event: string) => readonly string[];
  readonly traces: () => readonly string[];
}

/** 一个真客户端接一个假 hc；`hc` 给脚本内容，或者给一个不存在的程序路径。重连排得很远，一条用例里只排一次。 */
function openBench(hc: readonly string[] | string): Bench {
  const root = mkdtempSync(join(tmpdir(), "orca-raw-errors-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const bin = typeof hc === "string" ? hc : join(root, "hc");
  if (typeof hc !== "string") {
    writeFileSync(bin, ["#!/bin/sh", ...hc, ""].join("\n"), "utf8");
    chmodSync(bin, 0o755);
  }
  const logger = createFileLogger({ logDir: join(root, "log"), ...LIMITS });
  const client = createHerdrClient({ bin, logger, reconnectInitialMs: 60_000, reconnectMaxMs: 60_000, heartbeatTimeoutMs: 60_000 });
  cleanups.push(() => client.close());
  const file = join(root, "log", "diagnostic.jsonl");
  const read = (): string => { logger.warn("test_flush"); return existsSync(file) ? readFileSync(file, "utf8") : ""; };
  return {
    bin, logger, client,
    start: () => client.start({ onSnapshot: () => Promise.resolve(), onEvent: () => Promise.resolve() }),
    landed: (event) => read().split("\n").filter((line) => line.includes(`"event":"${event}"`)),
    traces: () => tracesIn(read()),
  };
}

/** 看一眼终端，拿到调用方收到的错误。 */
async function attachFailure(client: HerdrClientPort): Promise<unknown> {
  return client.attachTerminal?.({ terminal: "t1" }).then(() => "attached", (err: unknown) => err);
}
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : "");

const helloError = JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32001, message: RAW, data: { kind: "refused" } } });

it("标准 1、2、5：看终端时 hc 往 stderr 写原文又拒绝握手，日志记字节数和原因码，调用方收到的错误码不变", async () => {
  const bench = openBench(["read -r _", `printf '%s' '${RAW}' >&2`, `printf '%s\\n' '${helloError}'`, ...HANG]);
  expect(await attachFailure(bench.client)).toMatchObject({ name: "HerdrRpcError", code: -32001, data: { kind: "refused" } });
  await vi.waitFor(() => { expect(bench.landed("herdr_framed_stderr"), "stderr 那条真的写进了文件").toHaveLength(1); }, SETTLE);
  // 原文里有中文，字符数和字节数对不上，记错了看得出来。
  expect(bench.landed("herdr_framed_stderr")[0]).toContain(`"bytes":${String(Buffer.byteLength(RAW))}`);
  expect(bench.landed("herdr_framed_hello_failed")[0]).toContain('"reason":"refused"');
  expect(bench.traces()).toEqual([]);
});

it("标准 1、2、3：hc 不在时，各条连接断开的日志、重连排期、看终端的报错都写明起不来，不带程序路径", async () => {
  const bench = openBench("/home/raw-owner/private/hc");
  await bench.start();
  const attach = messageOf(await attachFailure(bench.client));
  await expect(bench.client.getDoc?.({ name: "notes" })).rejects.toThrow("herdr");
  for (const event of ["herdr_rpc_connection_closed", "herdr_doc_connection_closed", "herdr_events_connection_closed", "herdr_reconnect_scheduled"]) {
    await vi.waitFor(() => { expect(bench.landed(event), event).not.toEqual([]); }, SETTLE);
    expect(bench.landed(event)[0], event).toMatch(/spawn.*ENOENT/u);
  }
  expect(bench.landed("herdr_initial_connect_failed")).toHaveLength(1);
  expect(bench.landed("herdr_framed_hello_failed")).toHaveLength(1);
  expect(attach).toMatch(/spawn.*ENOENT/u);
  expect(tracesIn(attach)).toEqual([]);
  expect(bench.traces()).toEqual([]);
});

it.each([
  { title: "自己退出", last: "exit 7", says: "code=7 signal=null" },
  { title: "被信号杀掉", last: "kill -9 $$", says: "code=null signal=SIGKILL" },
])("标准 2、3：hc $title，断开原因、重连排期、看终端的报错照旧写退出码和信号", async ({ last, says }) => {
  const bench = openBench(["read -r _", `printf '%s' '${RAW}' >&2`, last]);
  await bench.start();
  const attach = messageOf(await attachFailure(bench.client));
  await expect(bench.client.getDoc?.({ name: "notes" })).rejects.toThrow(says);
  await expect(bench.client.listTerminals()).rejects.toThrow(says);
  for (const event of ["herdr_rpc_connection_closed", "herdr_doc_connection_closed", "herdr_events_connection_closed", "herdr_reconnect_scheduled"]) {
    await vi.waitFor(() => { expect(bench.landed(event), event).not.toEqual([]); }, SETTLE);
    expect(bench.landed(event)[0], event).toContain(says);
  }
  expect(attach).toContain(says);
  expect(bench.traces()).toEqual([]);
});

/** 记下这段时间里起的子进程，好从外面弄断它的输入管道：系统自己报的错只有「write EPIPE」，带不出原文。 */
function recordChildren(): (bin: string) => readonly ChildProcess[] {
  const children: ChildProcess[] = [];
  const onSpawn = (message: unknown): void => {
    if (typeof message === "object" && message !== null && "process" in message && message.process instanceof ChildProcess) children.push(message.process);
  };
  subscribe("child_process", onSpawn);
  cleanups.push(() => { unsubscribe("child_process", onSpawn); });
  return (bin) => children.filter((child) => child.spawnfile === bin);
}

it.each([
  { title: "认得出的原因", err: () => Object.assign(new Error(RAW), { code: "EPIPE" }), says: /stdin.*EPIPE/u },
  { title: "认不出的原因", err: () => new Error(RAW), says: /stdin.*call_failed/u },
])("标准 1、2、3：往 hc 写的管道断了，$title，断开原因、重连排期、看终端的报错都不带原文", async ({ err, says }) => {
  const childrenOf = recordChildren();
  const bench = openBench(HANG);
  const started = bench.start();
  const attach = attachFailure(bench.client);
  expect(childrenOf(bench.bin), "rpc、events、看终端各一条").toHaveLength(3);
  for (const child of childrenOf(bench.bin)) child.stdin?.destroy(err());
  await started;
  const failure = messageOf(await attach);
  for (const event of ["herdr_rpc_connection_closed", "herdr_events_connection_closed", "herdr_reconnect_scheduled"]) {
    expect(bench.landed(event)[0], event).toMatch(says);
  }
  expect(bench.landed("herdr_framed_hello_failed")).toHaveLength(1);
  expect(failure).toMatch(says);
  expect(tracesIn(failure)).toEqual([]);
  expect(bench.traces()).toEqual([]);
});

it("标准 4、5：连到一半客户端停了，日志里看得出是自己停的，不排重连，之后调用照旧说已停", async () => {
  const bench = openBench(HANG);
  const started = bench.start();
  await bench.client.close();
  await started;
  const [failed] = bench.landed("herdr_initial_connect_failed");
  expect(failed?.replace("herdr_initial_connect_failed", "")).toMatch(/stopped|closed|caller/u);
  expect(bench.landed("herdr_reconnect_scheduled")).toEqual([]);
  expect(messageOf(await attachFailure(bench.client))).toBe("herdr client is stopped");

  const scope = createHerdrProcessScope();
  await scope.close();
  const reasons: string[] = [];
  scope.openRawTransport({ bin: bench.bin }, { onStdout: () => undefined, onStderr: () => undefined, onDisconnect: (reason) => { reasons.push(reason); } });
  await vi.waitFor(() => { expect(reasons).toEqual(["scope_closed"]); }, SETTLE);
});
