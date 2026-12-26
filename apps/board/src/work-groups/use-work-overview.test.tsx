// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_BOARD_STORE_SNAPSHOT } from "../agents/state/board-store-projection.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { useWorkOverview } from "./use-work-overview.ts";
import { found, overview, waiting, type WorkOverview } from "./work-overview-test-fixture.ts";

const ORIGIN = `${["http", "://"].join("")}127.0.0.1:47131`;
const DEFAULT_REFRESH_MS = 60_000;
const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const;

type DeferredResponse = {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (body: WorkOverview, status?: number) => void;
};

function createStubApi() {
  const requests: DeferredResponse[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: ORIGIN,
    getToken: () => "tok-test",
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const deferred = Promise.withResolvers<Response>();
      requests.push({
        signal: request.signal,
        resolve: (body, status = 200) => {
          deferred.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
        },
      });
      return deferred.promise;
    },
  });
  return { apiBundle, requests };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

function mountOverview(apiBundle: ReturnType<typeof createStubApi>["apiBundle"], onUnauthorized = vi.fn()) {
  const snapshot = { ...EMPTY_BOARD_STORE_SNAPSHOT, hasSnapshot: true, connectionState: "connected" as const };
  return renderHook(() => useWorkOverview({
    enabled: true,
    locale: "zh-CN",
    apiBundle,
    snapshot,
    onOpenAgent: vi.fn(),
    onOpenIssue: vi.fn(),
    onUnauthorized,
    onVersionMismatch: vi.fn(),
  }));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("上一个查询卡着没回来时，定时重查到点放弃旧请求重发，旧请求晚回来不覆盖新数据", async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const { apiBundle, requests } = createStubApi();
  const { result } = mountOverview(apiBundle);
  await flushMicrotasks();

  expect(requests).toHaveLength(1);
  requests[0]?.resolve(overview({ waiting: found([waiting("report/1", { question: "第一条" })]) }));
  await flushMicrotasks();

  // 到点发出第 2 次请求并一直卡着不返回
  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REFRESH_MS); });
  await flushMicrotasks();
  expect(requests).toHaveLength(2);

  // 再过一个轮询间隔，定时重查放弃卡住的第 2 次并重发第 3 次
  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REFRESH_MS); });
  await flushMicrotasks();
  expect(requests).toHaveLength(3);
  expect(requests[1]?.signal?.aborted).toBe(true);

  requests[2]?.resolve(overview({ waiting: found([waiting("report/3", { question: "第三条" })]) }));
  await flushMicrotasks();
  expect(result.current.stageModel.state.status).toBe("ready");
  expect(result.current.waitingBadge?.text).toBe("1");

  // 晚到的旧请求不能覆盖新结果
  requests[1]?.resolve(overview({ waiting: found([]) }));
  await flushMicrotasks();
  expect(result.current.waitingBadge?.text).toBe("1");
});

it("上一个查询卡着没回来时，手动重试放弃旧请求重发并复位 refreshing 状态", async () => {
  const { apiBundle, requests } = createStubApi();
  const { result } = mountOverview(apiBundle);
  await flushMicrotasks();

  expect(requests).toHaveLength(1);
  requests[0]?.resolve(overview({ waiting: found([waiting("report/1", { question: "初始" })]) }));
  await flushMicrotasks();

  act(() => { result.current.stageModel.onRetry(); });
  await flushMicrotasks();
  expect(requests).toHaveLength(2);
  expect(result.current.stageModel.state).toMatchObject({ status: "ready", isRefreshing: true });

  // 第二次卡住时再次手动重试，应放弃旧请求并发出第三次
  act(() => { result.current.stageModel.onRetry(); });
  await flushMicrotasks();
  expect(requests).toHaveLength(3);
  expect(requests[1]?.signal?.aborted).toBe(true);

  requests[2]?.resolve(overview({ waiting: found([]) }));
  await flushMicrotasks();
  expect(result.current.stageModel.state).toMatchObject({ status: "ready", isRefreshing: false });
  expect(result.current.waitingBadge?.text).toBe("0");
});

it("收到未授权响应后停止定时重查", async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  const { apiBundle, requests } = createStubApi();
  const onUnauthorized = vi.fn();
  mountOverview(apiBundle, onUnauthorized);
  await flushMicrotasks();

  expect(requests).toHaveLength(1);
  requests[0]?.resolve(overview({}), 401);
  await flushMicrotasks();
  expect(onUnauthorized).toHaveBeenCalledTimes(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REFRESH_MS * 3); });
  await flushMicrotasks();
  expect(requests).toHaveLength(1);
});
