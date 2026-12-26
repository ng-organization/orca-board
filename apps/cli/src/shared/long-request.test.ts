import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import {
  BearerTokenSchema,
  MergeWorkGroupOutputSchema,
  contract,
  listContractProcedures,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { callContractProcedure, type RpcCallResult } from "./client.ts";
import { CLI_EXIT_CODES } from "./exit-codes.ts";
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
  DEFAULT_LONG_WAIT_GRACE_MS,
  MAX_MERGE_POLL_INTERVAL_MS,
  MAX_MERGE_WAIT_MINUTES,
  extractMergeTargetParams,
  fetchWithHeadersTimeout,
  isLongWaitMergeRequest,
  isMidFlightDisconnectError,
  resolveLongWaitTimeoutMs,
} from "./long-request.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator } from "./messages.ts";

const GROUP = "wg-1958-abc123";
const TOKEN = BearerTokenSchema.parse("t".repeat(43));
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) await fn();
  }
});

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => { resolve(); });
  });
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => { resolve(); });
  }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${String(addr.port)}/api`;
}

function makeFetchErr(code: string, name = "Error", syscall?: string): TypeError {
  const extra = syscall !== undefined ? { name, code, syscall } : { name, code };
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), extra) });
}

function errorDetailOf(res: RpcCallResult<unknown>): {
  readonly ok: boolean;
  readonly exitCode?: number;
  readonly code?: string;
  readonly aiHint?: string;
  readonly aiHintText?: string;
  readonly detailKey?: string | undefined;
  readonly detail?: string | undefined;
  readonly retryable?: boolean;
} {
  if (res.ok) return { ok: true };
  return {
    ok: false,
    exitCode: res.failure.exitCode,
    code: res.failure.envelope.error.code,
    aiHint: res.failure.envelope.error.aiHint,
    aiHintText: res.failure.envelope.error.aiHintText,
    detailKey: res.failure.envelope.error.detailKey,
    detail: res.failure.envelope.error.detail,
    retryable: res.failure.envelope.error.retryable,
  };
}

function mergeReply(): ReturnType<typeof MergeWorkGroupOutputSchema.parse> {
  return MergeWorkGroupOutputSchema.parse({
    groupId: GROUP,
    prNumber: 42,
    prUrl: "https://github.com/acme/widgets/pull/42",
    repoSlug: "acme/widgets",
    headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d",
    method: "merge_queue",
    status: "merged",
    enqueued: true,
    inboxSeq: 1,
    failedChecks: [],
    summary: "PR #42 merged",
  });
}

it("只给 merge（wait!==false）和 waitAll 放宽时限，其他命令（含 wait）返回 null", () => {
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true, waitMinutes: 10 })).toBe(
    10 * 60_000 + MAX_MERGE_POLL_INTERVAL_MS + DEFAULT_LONG_WAIT_GRACE_MS,
  );
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42 })).toBe(
    MAX_MERGE_WAIT_MINUTES * 60_000 + MAX_MERGE_POLL_INTERVAL_MS + DEFAULT_LONG_WAIT_GRACE_MS,
  );
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: false, waitMinutes: 10 })).toBeNull();
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], { timeoutSeconds: 120 }, 5_000)).toBe(DEFAULT_FETCH_HEADERS_TIMEOUT_MS);
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], { timeoutSeconds: 400 }, 5_000)).toBe(405_000);
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], {}, 5_000)).toBe(DEFAULT_FETCH_HEADERS_TIMEOUT_MS);
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], { timeoutSeconds: 9_999 }, 0)).toBe(3_600_000);
  expect(resolveLongWaitTimeoutMs(["workGroups", "wait"], { groupId: GROUP, timeoutSeconds: 600 })).toBeNull();
  expect(resolveLongWaitTimeoutMs(["workGroups", "list"], undefined)).toBeNull();

  expect(isLongWaitMergeRequest(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true })).toBe(true);
  expect(isLongWaitMergeRequest(["workGroups", "merge"], { groupId: GROUP, pr: 42 })).toBe(true);
  expect(isLongWaitMergeRequest(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: false })).toBe(false);
  expect(isLongWaitMergeRequest(["workGroups", "waitAll"], { timeoutSeconds: 60 })).toBe(false);

  expect(extractMergeTargetParams({ groupId: GROUP, pr: 42 })).toEqual({ groupId: GROUP, pr: "42" });
  expect(extractMergeTargetParams({})).toEqual({ groupId: "<groupId>", pr: "<pr>" });
});

it("性质：任意合法等待时长下限不低于 300s，merge 覆盖最长轮询间隔，且不溢出 setTimeout", () => {
  const graces = [0, 1, 30_000, DEFAULT_LONG_WAIT_GRACE_MS];
  for (let waitMinutes = 1; waitMinutes <= MAX_MERGE_WAIT_MINUTES; waitMinutes += 1) {
    for (const graceMs of graces) {
      const timeoutMs = resolveLongWaitTimeoutMs(
        ["workGroups", "merge"],
        { groupId: GROUP, pr: 42, wait: true, waitMinutes },
        graceMs,
      );
      expect(timeoutMs).not.toBeNull();
      if (timeoutMs === null) continue;
      expect(timeoutMs).toBeGreaterThanOrEqual(DEFAULT_FETCH_HEADERS_TIMEOUT_MS);
      expect(timeoutMs).toBeGreaterThanOrEqual(waitMinutes * 60_000 + MAX_MERGE_POLL_INTERVAL_MS + graceMs);
      expect(timeoutMs).toBeLessThanOrEqual(MAX_NODE_TIMEOUT_MS);
    }
  }

  const sampleSeconds = [0.001, 0.3, 1, 30, 60, 239, 240, 299, 300, 301, 600, 1_800, 3_600];
  for (const timeoutSeconds of sampleSeconds) {
    for (const graceMs of graces) {
      const timeoutMs = resolveLongWaitTimeoutMs(["workGroups", "waitAll"], { timeoutSeconds }, graceMs);
      expect(timeoutMs).not.toBeNull();
      if (timeoutMs === null) continue;
      expect(timeoutMs).toBeGreaterThanOrEqual(DEFAULT_FETCH_HEADERS_TIMEOUT_MS);
      expect(timeoutMs).toBeGreaterThanOrEqual(Math.ceil(timeoutSeconds * 1_000) + graceMs);
      expect(timeoutMs).toBeLessThanOrEqual(MAX_NODE_TIMEOUT_MS);
    }
  }

  const procedures = listContractProcedures(contract).map((entry) => entry.keyPath);
  const relaxedWhenNoWait = procedures.filter(
    (keyPath) => resolveLongWaitTimeoutMs(keyPath.split("."), { wait: false, waitMinutes: 1_440, timeoutSeconds: 3_600 }) !== null,
  );
  expect(relaxedWhenNoWait.sort()).toEqual(["workGroups.waitAll"]);
});

it("准确区分连接前失败（含 syscall=connect）与请求发出后的断连/超时", () => {
  for (const code of ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"]) {
    expect.soft(isMidFlightDisconnectError(makeFetchErr(code)), code).toBe(false);
  }
  for (const code of ["ETIMEDOUT", "ECONNRESET"]) {
    expect.soft(isMidFlightDisconnectError(makeFetchErr(code, "Error", "connect")), `connect:${code}`).toBe(false);
  }
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    expect.soft(isMidFlightDisconnectError(makeFetchErr(code)), code).toBe(true);
  }
  expect(isMidFlightDisconnectError(new Error("boom"))).toBe(false);
});

it("生产默认路径：merge(wait=true) 与 waitAll 绕开默认 fetch 超时，list/wait/merge(wait=false) 继续走默认 fetch", async () => {
  const apiBaseUrl = await startServer((req, res) => {
    const url = req.url ?? "";
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url === "/api/work-groups/wait-all") {
        res.end(JSON.stringify({ timedOut: false, reason: "notices", notices: [] }));
        return;
      }
      res.end(JSON.stringify(mergeReply()));
    });
  });

  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(makeFetchErr("UND_ERR_HEADERS_TIMEOUT", "HeadersTimeoutError"));
  const opts = { router: contract, apiBaseUrl, token: TOKEN, translator: createI18nCliTranslator("zh-CN") };

  const merged = await callContractProcedure(opts, ["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true, waitMinutes: 1 });
  const waitedAll = await callContractProcedure(opts, ["workGroups", "waitAll"], { timeoutSeconds: 1, includeMainAhead: true });
  expect.soft(merged).toMatchObject({ ok: true, data: { status: "merged", prNumber: 42 } });
  expect.soft(waitedAll).toMatchObject({ ok: true, data: { timedOut: false, reason: "notices" } });
  expect(fetchSpy).not.toHaveBeenCalled();

  const listRes = await callContractProcedure(opts, ["workGroups", "list"], undefined);
  const waitRes = await callContractProcedure(opts, ["workGroups", "wait"], { groupId: GROUP, timeoutSeconds: 1 });
  const mergeNoWaitRes = await callContractProcedure(opts, ["workGroups", "merge"], {
    groupId: GROUP, pr: 42, wait: false, waitMinutes: 1,
  });
  expect(fetchSpy).toHaveBeenCalledTimes(3);

  for (const [label, res] of [
    ["list", listRes],
    ["wait", waitRes],
    ["merge(wait=false)", mergeNoWaitRes],
  ] as const) {
    expect.soft(errorDetailOf(res), label).toMatchObject({
      ok: false,
      code: "BACKEND_UNAVAILABLE",
      detailKey: CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
    });
  }
});

it("等合并中途断线或超时给双语核查提示且不建议退避重试；连接拒绝照旧报连不上", async () => {
  const baseOpts = {
    router: contract,
    apiBaseUrl: "http://127.0.0.1:47821/api/v1",
    token: TOKEN,
  };

  for (const err of [
    makeFetchErr("UND_ERR_HEADERS_TIMEOUT", "HeadersTimeoutError"),
    makeFetchErr("ECONNRESET"),
    makeFetchErr("UND_ERR_SOCKET"),
  ]) {
    const zhRes = await callContractProcedure(
      { ...baseOpts, translator: createI18nCliTranslator("zh-CN"), fetchImpl: () => Promise.reject(err) },
      ["workGroups", "merge"],
      { groupId: GROUP, pr: 42, wait: true },
    );
    const zh = errorDetailOf(zhRes);
    expect.soft(zh).toMatchObject({
      ok: false,
      exitCode: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
      detailKey: CLI_DETAIL_I18N_KEYS.MERGE_CONNECTION_LOST,
      retryable: false,
      aiHint: "report_internal_error",
    });
    expect.soft(zh.aiHintText).not.toMatch(/退避重试/u);
    expect.soft(zh.detail).toContain(`orca work-groups get --group-id ${GROUP}`);
    expect.soft(zh.detail).toContain("gh pr view 42 --json state,autoMergeRequest");
    expect.soft(zh.detail).toContain("-R <owner/repo>");
    expect.soft(zh.detail).toContain("gh api graphql");
    expect.soft(zh.detail).toContain("isInMergeQueue");
    expect.soft(zh.detail).toContain("orca:merge");
    expect.soft(zh.detail).not.toMatch(/PR 页面/u);
    expect.soft(zh.detail).toMatch(/无法确认.*之后.*MERGED.*autoMergeRequest.*合并队列.*OPEN/u);

    const enRes = await callContractProcedure(
      { ...baseOpts, translator: createI18nCliTranslator("en"), fetchImpl: () => Promise.reject(err) },
      ["workGroups", "merge"],
      { groupId: GROUP, pr: 42, wait: true },
    );
    const en = errorDetailOf(enRes);
    expect.soft(en).toMatchObject({
      ok: false,
      exitCode: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
      detailKey: CLI_DETAIL_I18N_KEYS.MERGE_CONNECTION_LOST,
      retryable: false,
      aiHint: "report_internal_error",
    });
    expect.soft(en.detail).toContain(`orca work-groups get --group-id ${GROUP}`);
    expect.soft(en.detail).toContain("gh pr view 42 --json state,autoMergeRequest");
    expect.soft(en.detail).toContain("-R <owner/repo>");
    expect.soft(en.detail).toContain("gh api graphql");
    expect.soft(en.detail).toContain("isInMergeQueue");
    expect.soft(en.detail).toContain("orca:merge");
    expect.soft(en.detail).not.toMatch(/PR page|already accepted/iu);
    expect.soft(en.detail).toMatch(/cannot confirm whether.*after.*MERGED.*autoMergeRequest.*merge queue.*OPEN/iu);
  }

  const downRes = await callContractProcedure(
    {
      ...baseOpts,
      translator: createI18nCliTranslator("zh-CN"),
      fetchImpl: () => Promise.reject(makeFetchErr("ECONNREFUSED")),
    },
    ["workGroups", "merge"],
    { groupId: GROUP, pr: 42, wait: true },
  );
  expect.soft(errorDetailOf(downRes)).toMatchObject({
    ok: false,
    exitCode: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
    detailKey: CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
    retryable: true,
  });

  const dropUrl = await startServer((req) => {
    req.resume();
    req.on("end", () => {
      req.socket.destroy();
    });
  });
  const lostRes = await callContractProcedure(
    { router: contract, apiBaseUrl: dropUrl, token: TOKEN, translator: createI18nCliTranslator("zh-CN") },
    ["workGroups", "merge"],
    { groupId: GROUP, pr: 42, wait: true },
  );
  expect.soft(errorDetailOf(lostRes)).toMatchObject({
    ok: false,
    exitCode: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
    detailKey: CLI_DETAIL_I18N_KEYS.MERGE_CONNECTION_LOST,
    retryable: false,
    aiHint: "report_internal_error",
  });
});

it("建连超时与建连前无 syscall 标记的错误一律判为连接前失败", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket): Socket {
    return this;
  });
  const pending = callContractProcedure(
    { router: contract, apiBaseUrl: "http://127.0.0.1:9/api", token: TOKEN },
    ["workGroups", "merge"],
    { groupId: GROUP, pr: 42, wait: true },
  );
  await vi.advanceTimersByTimeAsync(DEFAULT_CONNECT_TIMEOUT_MS);
  const timeoutRes = await pending;
  expect.soft(errorDetailOf(timeoutRes)).toMatchObject({
    ok: false,
    detailKey: CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
  });

  vi.restoreAllMocks();
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket): Socket {
    process.nextTick(() => {
      this.destroy(Object.assign(new Error("socket reset before connect"), { code: "ECONNRESET" }));
    });
    return this;
  });
  const resetRes = await callContractProcedure(
    { router: contract, apiBaseUrl: "http://127.0.0.1:9/api", token: TOKEN },
    ["workGroups", "merge"],
    { groupId: GROUP, pr: 42, wait: true },
  );
  expect.soft(errorDetailOf(resetRes)).toMatchObject({
    ok: false,
    detailKey: CLI_DETAIL_I18N_KEYS.BACKEND_NOT_RUNNING,
  });
});

it("fetchWithHeadersTimeout 支持 AbortSignal 覆盖、收到头后 abort 清计时器、204、响应 close、超时与请求头约定", async () => {
  const slowArrived = createDeferred();
  const bodyStarted = createDeferred();
  const pendingResponses: ServerResponse[] = [];
  let seenPostHeaders: IncomingMessage["headers"] | undefined;
  const apiUrl = await startServer((req, res) => {
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/empty-post") {
      seenPostHeaders = req.headers;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      return;
    }
    if (req.url === "/truncated-close") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
      res.write("abc");
      res.flushHeaders();
      res.socket?.end();
      return;
    }
    if (req.url === "/stall-body") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      pendingResponses.push(res);
      bodyStarted.resolve();
      return;
    }
    pendingResponses.push(res);
    slowArrived.resolve();
  });
  cleanups.push(() => {
    for (const res of pendingResponses) res.destroy();
    return Promise.resolve();
  });
  const origin = apiUrl.replace(/\/api$/u, "");

  const emptyRes = await fetchWithHeadersTimeout(new Request(`${origin}/empty`), undefined, 500, 500);
  expect(emptyRes.status).toBe(204);
  expect(await emptyRes.text()).toBe("");

  const socketTimeoutSpy = vi.spyOn(Socket.prototype, "setTimeout");
  const emptyPostRes = await fetchWithHeadersTimeout(
    new Request(`${origin}/empty-post`, { method: "POST", headers: { "accept-encoding": "gzip, br" } }),
    { signal: null },
    500,
    500,
  );
  expect(emptyPostRes.status).toBe(200);
  expect(seenPostHeaders?.["content-length"]).toBe("0");
  expect(seenPostHeaders?.["accept-encoding"]).toBe("identity");
  expect(seenPostHeaders?.["connection"]).toBe("close");
  expect(socketTimeoutSpy).toHaveBeenCalledWith(0);
  socketTimeoutSpy.mockRestore();

  const overrideRes = await fetchWithHeadersTimeout(
    new Request(`${origin}/empty`, { signal: AbortSignal.abort() }),
    { signal: null },
    500,
    500,
  );
  expect(overrideRes.status).toBe(204);

  const startedAt = Date.now();
  await expect(
    fetchWithHeadersTimeout(new Request(`${origin}/truncated-close`), undefined, 500, 5_000),
  ).rejects.toSatisfy((err: unknown) => isMidFlightDisconnectError(err));
  expect(Date.now() - startedAt).toBeLessThan(1_000);

  const controller = new AbortController();
  const abortedPromise = fetchWithHeadersTimeout(
    new Request(`${origin}/slow`),
    { signal: controller.signal },
    500,
    500,
  );
  await slowArrived.promise;
  controller.abort();
  await expect(abortedPromise).rejects.toThrow(/abort/iu);

  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
  const bodyAbortController = new AbortController();
  const bodyAbortPromise = fetchWithHeadersTimeout(
    new Request(`${origin}/stall-body`),
    { signal: bodyAbortController.signal },
    500,
    30_000,
  );
  await bodyStarted.promise;
  const callsBeforeAbort = clearTimeoutSpy.mock.calls.length;
  bodyAbortController.abort();
  await expect(bodyAbortPromise).rejects.toThrow(/abort/iu);
  expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(callsBeforeAbort);

  await expect(
    fetchWithHeadersTimeout(new Request(`${origin}/slow`), undefined, 100, 500),
  ).rejects.toSatisfy((err: unknown) => {
    const cause = err instanceof Error ? err.cause : undefined;
    return cause instanceof Error && "code" in cause && cause.code === "UND_ERR_HEADERS_TIMEOUT";
  });

  await expect(
    fetchWithHeadersTimeout(new Request(`${origin}/stall-body`), undefined, 500, 100),
  ).rejects.toSatisfy((err: unknown) => isMidFlightDisconnectError(err));
});
