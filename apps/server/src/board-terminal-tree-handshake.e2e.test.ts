import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { HerdrRpcError, openHerdrConnection, type HerdrConnection } from "./adapters/herdr-connection.ts";
import { createNoopLogger } from "./adapters/logger.ts";
import { withTreeBoard, type TreeTerminal } from "./board-terminal-tree-test-fixture.ts";

// #581 验收：board-terminal-tree 夹具里的假 herdr-core 要照真协议回 `hello` 握手、对没实现的方法立刻回 -32601，
// 不能再让看板后台每次启动白等 10 秒握手超时（herdr-client 的 RPC 超时是 10_000ms，`hello` 在启动的必经路上）。
// 只通过已导出的 withTreeBoard 从外面看：
// - 第 1 条：看板起来后，从本进程的子进程里找到后台正连着的假 herdr-core（后台按 `<bin> connect` 起它），
//   自己另开连接去问 `hello` 和一个没实现的方法；
// - 第 2 条：量一次 withTreeBoard 从调用到进入回调的耗时。基线上这段里固定白等 10 秒，必定超过上限；
//   修好后基线实测的其余开销（建看板、起浏览器、打开页面）约 2.8 秒，上限给到 9 秒留三倍余量。
const PROBE_CALL_TIMEOUT_MS = 2_000;
const BOARD_READY_LIMIT_MS = 9_000;

const TERMINALS: readonly TreeTerminal[] = [
  { address: "t1", name: "lead-claude", kind: "claude", project: "alpha-repo", parent: null, labels: { role: "planner" } },
  { address: "t2", name: "child-agy", kind: "agy", project: "alpha-repo", parent: "t1" },
];

const HelloResultSchema = z.object({
  core: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  framed: z.boolean(),
  version: z.string().min(1),
  generation: z.number().int(),
  features: z.array(z.string()),
  methods: z.array(z.string()).refine((methods) => methods.includes("hello"), "methods 里要列出 hello"),
});

type Settled =
  | { readonly kind: "result"; readonly value: unknown }
  | { readonly kind: "error"; readonly code: number | null; readonly message: string };

const probeDirs: string[] = [];

afterEach(() => {
  while (probeDirs.length > 0) {
    const dir = probeDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function listChildCommands(): ReadonlyMap<number, string> {
  const out = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const children = new Map<number, string>();
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) continue;
    if (Number(match[2]) === process.pid) children.set(Number(match[1]), match[3].trim());
  }
  return children;
}

// 后台按 `<bin> connect` 起假 herdr-core；脚本靠 shebang 起时 args 是 `node <bin> connect`，取 connect 前一段。
function fakeCoreBinsSpawnedSince(before: ReadonlyMap<number, string>): readonly string[] {
  const bins = new Set<string>();
  for (const [pid, args] of listChildCommands()) {
    if (before.has(pid)) continue;
    const parts = args.split(/\s+/u);
    if (parts.length >= 2 && parts.at(-1) === "connect") {
      const bin = parts.at(-2);
      if (bin !== undefined) bins.add(bin);
    }
  }
  return [...bins];
}

function openProbe(bin: string, label: string): HerdrConnection {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-tree-hello-581-"));
  probeDirs.push(rootDir);
  return openHerdrConnection({
    bin,
    label,
    env: {
      PATH: process.env["PATH"],
      HC_SESSION: "isolated-board-terminal-tree-hello-581",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
      XDG_DATA_HOME: join(rootDir, "xdg-data"),
    },
    logger: createNoopLogger(),
  });
}

async function settle(call: Promise<unknown>): Promise<Settled> {
  try {
    return { kind: "result", value: await call };
  } catch (err: unknown) {
    if (err instanceof HerdrRpcError) return { kind: "error", code: err.code, message: err.message };
    return { kind: "error", code: null, message: err instanceof Error ? err.message : String(err) };
  }
}

function describeHello(outcome: Settled): Record<string, unknown> {
  if (outcome.kind === "error") return { 没回合法握手: outcome.message };
  const parsed = HelloResultSchema.safeParse(outcome.value);
  if (!parsed.success) return { 握手结果不合协议: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
  return { framed: parsed.data.framed };
}

function describeError(outcome: Settled): Record<string, unknown> {
  if (outcome.kind === "result") return { 不该成功: outcome.value };
  return outcome.code === null ? { 没回JSONRPC错误: outcome.message } : { code: outcome.code };
}

it("#581 1 假 herdr-core 收到 hello 立刻按协议回握手（core.id/core.name、version、generation、features、methods，framed 跟请求走），收到没实现的方法立刻回 -32601", async () => {
  const before = listChildCommands();
  await withTreeBoard(TERMINALS, "lead-claude", async () => {
    const bins = fakeCoreBinsSpawnedSince(before);
    expect(bins, "看板后台按 `<bin> connect` 连着唯一一个假 herdr-core").toHaveLength(1);
    const bin = bins[0] ?? "";
    const plain = openProbe(bin, "probe-hello-plain");
    const framed = openProbe(bin, "probe-hello-framed");
    const unknown = openProbe(bin, "probe-unknown-method");
    try {
      const [plainHello, framedHello, unknownMethod] = await Promise.all([
        settle(plain.call("hello", {}, z.unknown(), PROBE_CALL_TIMEOUT_MS)),
        settle(framed.call("hello", { framed: true }, z.unknown(), PROBE_CALL_TIMEOUT_MS)),
        settle(unknown.call("unknown.method", {}, z.unknown(), PROBE_CALL_TIMEOUT_MS)),
      ]);
      expect.soft(describeHello(plainHello), "不带 framed 的 hello：2 秒内回合法握手，framed=false").toEqual({ framed: false });
      expect.soft(describeHello(framedHello), "带 framed=true 的 hello：2 秒内回合法握手，framed=true").toEqual({ framed: true });
      expect.soft(describeError(unknownMethod), "没实现的方法：2 秒内回 JSON-RPC 错误 -32601").toEqual({ code: -32601 });
    } finally {
      await Promise.all([plain.close(), framed.close(), unknown.close()]);
    }
  });
});

it(`#581 2 用 withTreeBoard 起看板不再被 10 秒握手超时拖住：从调用到进入回调少于 ${String(BOARD_READY_LIMIT_MS)}ms`, async () => {
  const startedAt = performance.now();
  const readyMs: number[] = [];
  await withTreeBoard(TERMINALS, "lead-claude", () => {
    readyMs.push(performance.now() - startedAt);
    return Promise.resolve();
  });
  expect(readyMs, "进入回调时看板已打开、左栏已出现").toHaveLength(1);
  expect(readyMs[0] ?? Number.POSITIVE_INFINITY, "起看板（含建看板、起浏览器）的耗时").toBeLessThan(BOARD_READY_LIMIT_MS);
});
