import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import { HerdrRpcError, openHerdrConnection } from "../adapters/herdr-connection.ts";
import { createNoopLogger } from "../adapters/logger.ts";

// #755 验收：board.e2e.test.ts 偶发卡在最后一步「收实时更新」，直到 20 秒超时。
// 查实的原因：那份测试里的假 herdr-core 只回 events.subscribe / hello / terminal.list / machine.list，
// 看板会发的读屏 terminal.read、写「看过」标签 terminal.label 一概不回，后台每个这样的请求都干等满
// 10 秒 RPC 超时；后台的 RPC 连接一次只发一个请求，后面的全排在它们后面。后台每隔一个机器轮询周期
// （默认 5 秒）问一次 machine.list，轮询占着看板唯一的处理队列，SIGUSR1 推来的状态事件排在轮询后面，
// 20 秒内出不来。SIGUSR1 早于第一次轮询（后台起来约 5 秒）就通过，晚于它就必挂，所以是偶发。
//
// 第 1 条：原样跑 board.e2e.test.ts 的整段场景，只把「SIGUSR1 到达时轮询正排在前面」从偶发变成必然：
//   只假冒 setInterval（setTimeout 等照旧走真时钟），场景发 SIGUSR1 的那一刻先把定时器推进一个默认
//   轮询周期，让后台的机器轮询先进队列，再把信号原样送给假 herdr-core。基线上必定卡到 20 秒超时；修好后必定通过。
// 第 2 条：同一类情况都要挡住（照 #581）：在第 1 条的看板连着假 herdr-core 时，找到后台按 `<bin> connect`
//   起的那个程序，另开连接去问读屏 terminal.read、写标签 terminal.label 和一个没实现的方法，
//   2 秒内都要回话（结果或 JSON-RPC 错误），没实现的方法回 -32601，不能让后台的请求干等 10 秒。

const PROBE_CALL_TIMEOUT_MS = 2_000;
const UNKNOWN_METHOD = "orca.no-such-method-755";
const DEFAULT_MACHINE_POLL_MS = loadServerConfig({ env: {}, readFileText: () => null }).herdr.machine_poll_interval_ms;

type ProbeOutcome = "replied" | { readonly code: number } | { readonly noReply: string };

interface ProbeReport {
  readonly connectedBins: readonly string[];
  readonly outcomes: Readonly<Record<string, ProbeOutcome>>;
}

const probeDirs: string[] = [];
const probeReports: Promise<ProbeReport>[] = [];
let pollsAheadOfSignal = 0;

// 后台按 `<bin> connect` 起假 herdr-core；脚本靠 shebang 起时 args 是 `node <bin> connect`，取 connect 前一段。
function connectedFakeCoreBins(): readonly string[] {
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const bins = new Set<string>();
  for (const line of out.split("\n")) {
    const match = /^\s*\d+\s+(\d+)\s+(.+)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined || Number(match[1]) !== process.pid) continue;
    const args = match[2].trim().split(/\s+/u);
    const bin = args.at(-2);
    if (args.at(-1) === "connect" && bin !== undefined) bins.add(bin);
  }
  return [...bins];
}

async function askFakeCore(bin: string, method: string, params: Record<string, unknown>): Promise<ProbeOutcome> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-e2e-probe-755-"));
  probeDirs.push(rootDir);
  const conn = openHerdrConnection({
    bin,
    label: `probe-755-${method}`,
    env: {
      PATH: process.env["PATH"],
      HC_SESSION: "isolated-board-e2e-probe-755",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
      XDG_DATA_HOME: join(rootDir, "xdg-data"),
    },
    logger: createNoopLogger(),
  });
  try {
    await conn.call(method, params, z.unknown(), PROBE_CALL_TIMEOUT_MS);
    return "replied";
  } catch (err: unknown) {
    if (err instanceof HerdrRpcError) return { code: err.code };
    return { noReply: err instanceof Error ? err.message : String(err) };
  } finally {
    await conn.close();
  }
}

async function probeConnectedFakeCore(): Promise<ProbeReport> {
  const connectedBins = connectedFakeCoreBins();
  const bin = connectedBins[0];
  if (bin === undefined) return { connectedBins, outcomes: {} };
  const [read, label, unknown] = await Promise.all([
    askFakeCore(bin, "terminal.read", { terminal: "t1", lines: 20 }),
    askFakeCore(bin, "terminal.label", { terminal: "t1", labels: { "orca.probe-755": "1" } }),
    askFakeCore(bin, UNKNOWN_METHOD, {}),
  ]);
  return { connectedBins, outcomes: { "terminal.read": read, "terminal.label": label, [UNKNOWN_METHOD]: unknown } };
}

describe("#755 1 SIGUSR1 到达时后台机器轮询正排在状态事件前面，board.e2e.test.ts 原样跑也必定在时限内收到实时更新", async () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sendSignal = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
      if (signal === "SIGUSR1") {
        probeReports.push(probeConnectedFakeCore());
        vi.advanceTimersByTime(DEFAULT_MACHINE_POLL_MS);
        pollsAheadOfSignal += 1;
      }
      return sendSignal(pid, signal);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    while (probeDirs.length > 0) {
      const dir = probeDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  await import("../board.e2e.test.ts");

  it("#755 1 上面那条确实发过 SIGUSR1，且每次都先推进了一个机器轮询周期", () => {
    expect(DEFAULT_MACHINE_POLL_MS, "默认机器轮询周期").toBeGreaterThan(0);
    expect(pollsAheadOfSignal, "SIGUSR1 发送次数（都先让机器轮询进了队列）").toBeGreaterThan(0);
  });
});

it("#755 2 board.e2e.test.ts 连着的假 herdr-core 对 terminal.read、terminal.label 和没实现的方法 2 秒内都回话，没实现的方法回 -32601", async () => {
  const reports = await Promise.all(probeReports);
  expect(reports.length, "要先跑第 1 条：在它起的看板上去问").toBeGreaterThan(0);
  for (const report of reports) {
    expect(report.connectedBins, "看板后台按 `<bin> connect` 连着唯一一个假 herdr-core").toHaveLength(1);
    expect.soft(report.outcomes["terminal.read"], "读屏 terminal.read：2 秒内回结果或 JSON-RPC 错误").not.toHaveProperty("noReply");
    expect.soft(report.outcomes["terminal.label"], "写标签 terminal.label：2 秒内回结果或 JSON-RPC 错误").not.toHaveProperty("noReply");
    expect.soft(report.outcomes[UNKNOWN_METHOD], "没实现的方法：2 秒内回 -32601").toEqual({ code: -32601 });
  }
});
