// 验收打回的测试（#1958）。后台什么时候回话由后台说了算，命令端不能抢在前面掐断。
import { createServer, type Server, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { BearerTokenSchema, contract } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { callContractProcedure } from "./client.ts";
import { createI18nCliTranslator } from "./messages.ts";

const GROUP = "wg-1958-abc123";
const TOKEN = BearerTokenSchema.parse("t".repeat(43));
const MERGED = {
  groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", repoSlug: "acme/widgets",
  headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "merge_queue", status: "merged", enqueued: true,
  inboxSeq: 1, failedChecks: [], summary: "PR #42 merged",
};
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => { resolve(); });
  }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${String(addr.port)}`;
}

/** 后台收到请求后过了 `afterMs`（假钟）才回话，返回命令端拿到的结果。 */
async function replyAfter(procedure: readonly string[], input: unknown, body: unknown, afterMs: number): Promise<unknown> {
  let arrived: (res: ServerResponse) => void = () => undefined;
  const request = new Promise<ServerResponse>((resolve) => { arrived = resolve; });
  const origin = await listen(createServer((req, res) => {
    req.resume();
    req.on("end", () => { arrived(res); });
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = callContractProcedure({ router: contract, apiBaseUrl: `${origin}/api`, token: TOKEN }, procedure, input);
  const res = await request;
  await vi.advanceTimersByTimeAsync(afterMs);
  if (!res.destroyed) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
  return pending;
}

it("merge --wait-minutes 10：后台到点后下一次轮询才回话（轮询间隔最多配 600 秒），命令端仍拿到结果", async () => {
  // 后台只在轮询时判超时（work-group-merge-watcher 的 keepUnlessTimedOut），回话时间是 waitMinutes 之后再加最多一个轮询间隔。
  const result = await replyAfter(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true, waitMinutes: 10 }, MERGED, (10 * 60 + 600) * 1_000);
  expect(result).toMatchObject({ ok: true, data: { status: "merged" } });
});

it("merge --wait-minutes 1：后台 2 分钟后回话，改动前等得到，现在不能反而掐得更早", async () => {
  const result = await replyAfter(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true, waitMinutes: 1 }, MERGED, 120_000);
  expect(result).toMatchObject({ ok: true, data: { status: "merged" } });
});

it("wait-all 默认 30 秒：后台先巡查再计时，100 秒后回话（改动前等得到），不能报连不上", async () => {
  const body = { timedOut: true, reason: "timeout", notices: [] };
  const result = await replyAfter(["workGroups", "waitAll"], { timeoutSeconds: 30, includeMainAhead: true }, body, 100_000);
  expect(result).toMatchObject({ ok: true, data: { reason: "timeout" } });
});

it("中途断线：不叫人退避重试，说清不知道后台收没收下，断线前的旧合并记录不算已收下", async () => {
  const origin = await listen(createServer((req) => {
    req.resume();
    req.on("end", () => { req.socket.destroy(); });
  }));
  const result = await callContractProcedure(
    { router: contract, apiBaseUrl: `${origin}/api`, token: TOKEN, translator: createI18nCliTranslator("zh-CN") },
    ["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true },
  );
  if (result.ok) throw new Error("expected failure");
  const { error } = result.failure.envelope;
  expect.soft(error.detailKey).toBe("cli.error.merge_connection_lost");
  expect.soft(error.aiHint, "同一条报错里不能又说不要重送、又给退避重试的提示").not.toBe("retry_with_backoff");
  expect.soft(error.aiHintText).not.toMatch(/退避重试/u);
  expect.soft(error.detail).toMatch(/不知道|无法确认|不确定|未知/u);
  // 上一次送被移出队列也会在收件箱留一条 orca:merge，只有这次送之后的记录才算数。
  expect.soft(error.detail).toMatch(/之后|以后/u);
});

it("连接还没建起来就失败（系统的连接超时、握手时被重置）：请求一个字节没发出去，报连不上，不说中途断开", async () => {
  for (const code of ["ETIMEDOUT", "ECONNRESET"]) {
    vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket): Socket {
      process.nextTick(() => { this.destroy(Object.assign(new Error(`connect ${code}`), { code, syscall: "connect" })); });
      return this;
    });
    const result = await callContractProcedure(
      { router: contract, apiBaseUrl: "http://127.0.0.1:9/api", token: TOKEN },
      ["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true },
    );
    expect.soft(result, code).toMatchObject({ ok: false, failure: { envelope: { error: { detailKey: "cli.error.backend_not_running" } } } });
    vi.restoreAllMocks();
  }
});
