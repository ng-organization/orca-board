import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BearerTokenSchema, MergeWorkGroupOutputSchema, contract } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { callContractProcedure, type RpcCallResult } from "./client.ts";
import { CLI_EXIT_CODES } from "./exit-codes.ts";
import {
  DEFAULT_LONG_WAIT_GRACE_MS,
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
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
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
    server.close(() => { resolve(); });
  }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${String(addr.port)}/api`;
}

function makeFetchErr(code: string, name = "Error"): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { name, code }) });
}

function errorDetailOf(res: RpcCallResult<unknown>): {
  readonly ok: boolean;
  readonly exitCode?: number;
  readonly code?: string;
  readonly detailKey?: string | undefined;
  readonly detail?: string | undefined;
  readonly retryable?: boolean;
} {
  if (res.ok) return { ok: true };
  return {
    ok: false,
    exitCode: res.failure.exitCode,
    code: res.failure.envelope.error.code,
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

it("只给 merge（wait!==false）和 waitAll 计算放宽时限，其他命令（含 wait）返回 null", () => {
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: true, waitMinutes: 10 })).toBe(
    10 * 60_000 + DEFAULT_LONG_WAIT_GRACE_MS,
  );
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42 })).toBe(
    MAX_MERGE_WAIT_MINUTES * 60_000 + DEFAULT_LONG_WAIT_GRACE_MS,
  );
  expect(resolveLongWaitTimeoutMs(["workGroups", "merge"], { groupId: GROUP, pr: 42, wait: false, waitMinutes: 10 })).toBeNull();
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], { timeoutSeconds: 120 }, 5_000)).toBe(125_000);
  expect(resolveLongWaitTimeoutMs(["workGroups", "waitAll"], {}, 5_000)).toBe(35_000);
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

it("准确区分连接前失败（非中途断连）与请求发出后的断连/超时", () => {
  for (const code of ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"]) {
    expect.soft(isMidFlightDisconnectError(makeFetchErr(code)), code).toBe(false);
  }
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    expect.soft(isMidFlightDisconnectError(makeFetchErr(code)), code).toBe(true);
  }
  expect(isMidFlightDisconnectError(new Error("boom"))).toBe(false);
});

it("超过默认时限后放行回包时：merge(wait=true) 与 waitAll 等到真结果，list/wait/merge(wait=false) 照旧超时", async () => {
  const release = createDeferred();
  const seen = new Set<string>();
  const bothArrived = createDeferred();
  const apiBaseUrl = await startServer((req, res) => {
    const url = req.url ?? "";
    req.resume();
    req.on("end", () => {
      if (url === `/api/work-groups/${GROUP}/merge` || url === "/api/work-groups/wait-all") {
        seen.add(url);
        if (seen.size === 2) bothArrived.resolve();
      }
      release.promise.then(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/json" });
        if (url === "/api/work-groups/wait-all") {
          res.end(JSON.stringify({ timedOut: false, reason: "notices", notices: [] }));
          return;
        }
        if (url === `/api/work-groups/${GROUP}/wait`) {
          res.end(JSON.stringify({ groupId: GROUP, ended: false, reason: "timeout", terminal: null, unreadCount: 0 }));
          return;
        }
        if (url === "/api/work-groups") {
          res.end(JSON.stringify({ workGroups: [] }));
          return;
        }
        res.end(JSON.stringify(mergeReply()));
      }, (err: unknown) => {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      });
    });
  });

  const opts = {
    router: contract,
    apiBaseUrl,
    token: TOKEN,
    translator: createI18nCliTranslator("zh-CN"),
    defaultHeadersTimeoutMs: 25,
    longRequestGraceMs: 2_000,
  };

  const mergePromise = callContractProcedure(opts, ["workGroups", "merge"], {
    groupId: GROUP, pr: 42, wait: true, waitMinutes: 1,
  });
  const waitAllPromise = callContractProcedure(opts, ["workGroups", "waitAll"], {
    timeoutSeconds: 1, includeMainAhead: true,
  });
  await bothArrived.promise;

  // Run short-timeout calls until their own client headers timeout fires, proving the wait outlived defaultHeadersTimeoutMs.
  const listRes = await callContractProcedure(opts, ["workGroups", "list"], undefined);
  const waitRes = await callContractProcedure(opts, ["workGroups", "wait"], { groupId: GROUP, timeoutSeconds: 1 });
  const mergeNoWaitRes = await callContractProcedure(opts, ["workGroups", "merge"], {
    groupId: GROUP, pr: 42, wait: false, waitMinutes: 1,
  });

  release.resolve();
  const [merged, waitedAll] = await Promise.all([mergePromise, waitAllPromise]);

  expect.soft(merged).toMatchObject({ ok: true, data: { status: "merged", prNumber: 42 } });
  expect.soft(waitedAll).toMatchObject({ ok: true, data: { timedOut: false, reason: "notices" } });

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

it("连接拒绝（ECONNREFUSED）报 backend_not_running，真实中途断开（socket destroy）报 merge_connection_lost", async () => {
  const downRes = await callContractProcedure(
    {
      router: contract,
      apiBaseUrl: "http://127.0.0.1:47821/api",
      token: TOKEN,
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
  const lost = errorDetailOf(lostRes);
  expect.soft(lost).toMatchObject({
    ok: false,
    exitCode: CLI_EXIT_CODES.BACKEND_UNAVAILABLE,
    detailKey: CLI_DETAIL_I18N_KEYS.MERGE_CONNECTION_LOST,
    retryable: false,
  });
  expect.soft(lost.detail).toContain(`orca work-groups get --group-id ${GROUP}`);
  expect.soft(lost.detail).toContain("gh pr view 42 --json state,autoMergeRequest");
});

it("fetchWithHeadersTimeout 支持 AbortSignal、204 空响应体、headersTimeout 与响应体停滞超时", async () => {
  const slowArrived = createDeferred();
  const pendingResponses: ServerResponse[] = [];
  const apiUrl = await startServer((req, res) => {
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/stall-body") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      pendingResponses.push(res);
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

  await expect(
    fetchWithHeadersTimeout(new Request(`${origin}/slow`), undefined, 25, 500),
  ).rejects.toSatisfy((err: unknown) => {
    const cause = err instanceof Error ? err.cause : undefined;
    return cause instanceof Error && "code" in cause && cause.code === "UND_ERR_HEADERS_TIMEOUT";
  });

  await expect(
    fetchWithHeadersTimeout(new Request(`${origin}/stall-body`), undefined, 500, 25),
  ).rejects.toSatisfy((err: unknown) => isMidFlightDisconnectError(err));
});
