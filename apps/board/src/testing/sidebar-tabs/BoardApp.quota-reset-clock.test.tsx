// @vitest-environment happy-dom
// 页面不动、不发新请求：还剩多久跟着看板自己的时钟走，走过重置点自己换成「已重置 · 待刷新」。
// 整个 BoardApp 挂起来，只拨它的 now；设备的钟故意比后台慢 90 分钟，「现在」要用按后台校过的那个。
import {
  GetAgentQuotaOutputSchema, ListQuotaOutputSchema,
  type ConversationEvent, type QuotaWindow, type Segment3BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage, makeSeg3BoardSnapshot } from "../conversation/board-conversation-test-fixture.ts";
import { openBoardPage } from "../board-shell/open-board-page-test-fixture.ts";

const SERVER_NOW_MS = Date.parse("2026-12-07T10:10:00.000Z"); // makeSeg3BoardSnapshot 的 serverTime
const DEVICE_LAG_MS = 90 * 60_000;
const BASE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;
const PROJECTS_KEY = "orca-board.expanded-projects";

const iso = (offsetMs: number): string => new Date(SERVER_NOW_MS + offsetMs).toISOString();
const fiveHour: QuotaWindow = { status: "measured", usedPct: 42, resetsAt: iso(150_000) };
const sevenDay: QuotaWindow = { status: "measured", usedPct: 61, resetsAt: iso(3 * 86_400_000) };

const QUOTA_BODIES: Readonly<Record<string, unknown>> = {
  "/api/quota": ListQuotaOutputSchema.parse({
    providers: [{
      provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: iso(0),
      accounts: [{
        accountId: "2", slotNumber: 2, shortName: "backup", active: false, disabled: false, planLabel: null, fiveHour, sevenDay,
        extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: iso(0), lastKnownAt: null, retryAt: null,
      }],
    }],
    fetchedAt: iso(0), cacheTtlSeconds: 180, nextManualRefreshAt: null,
  }),
  "/api/quota/agents/m1:t1": GetAgentQuotaOutputSchema.parse({
    agentId: "m1:t1", provider: "claude_code", status: "matched", unavailableReason: null, source: "account_pool",
    accountId: "2", slotNumber: 2, shortName: "backup", poolKey: null, fiveHour, sevenDay,
    hasHighUsage: false, dataUpdatedAt: iso(0), staleAt: null, stale: false, fetchedAt: iso(0),
  }),
};

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem(PROJECTS_KEY);
});

interface MountedBoard {
  readonly user: UserEvent;
  readonly advanceSeconds: (seconds: number) => void;
  readonly quotaRequests: () => number;
}

function mountBoard(): MountedBoard {
  let deviceNowMs = SERVER_NOW_MS - DEVICE_LAG_MS;
  let quotaRequests = 0;
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const apiBundle = createBoardApiClient({
    baseUrl: BASE_ORIGIN, getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = QUOTA_BODIES[decodeURIComponent(new URL(req.url).pathname)];
      if (body === undefined) return baseFetch(req);
      quotaRequests += 1;
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    },
  });
  render(
    <BoardApp
      apiBundle={apiBundle} credentialStore={credentialStore} initialLocale="zh-CN" onReload={vi.fn()}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) }}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) }}
      now={() => deviceNowMs} tickIntervalMs={10}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  return {
    user: userEvent.setup(),
    advanceSeconds: (seconds) => { deviceNowMs += seconds * 1_000; },
    quotaRequests: () => quotaRequests,
  };
}

function visibleText(root: Element): string {
  return root.textContent.replace(/\s*·\s*/gu, " · ").replace(/\s+/gu, " ");
}

/** 从还剩 2 分 30 秒起，一分钟一分钟拨到过点，中间不碰页面；返回这期间多发了几次取额度的请求。 */
async function watchCountdown(board: MountedBoard, root: () => Element): Promise<number> {
  await waitFor(() => { expect(visibleText(root())).toContain("重置 · 还剩 2 分"); });
  const requestsBefore = board.quotaRequests();
  board.advanceSeconds(60);
  await waitFor(() => { expect(visibleText(root())).toContain("重置 · 还剩 1 分"); });
  board.advanceSeconds(60);
  await waitFor(() => { expect(visibleText(root())).toContain("重置 · 还剩不到 1 分"); });
  expect(visibleText(root())).toContain("42%");
  board.advanceSeconds(30);
  await waitFor(() => { expect(visibleText(root())).toContain("已重置 · 待刷新"); });
  expect(visibleText(root()), "旧百分比收掉").not.toContain("42%");
  expect(visibleText(root()), "没到点的窗口照旧").toContain("61%");
  return board.quotaRequests() - requestsBefore;
}

it("额度页：过一分钟数字自己变，走过重置点自己换成「已重置 · 待刷新」", async () => {
  const board = mountBoard();
  await screen.findByTestId("sidebar-project-list");
  await openBoardPage((el) => board.user.click(el), "quota");
  expect(await watchCountdown(board, () => screen.getByTestId("quota-page")), "中间没有重新取额度").toBe(0);
});

it("对话面板：过一分钟数字自己变，走过重置点自己换成「已重置 · 待刷新」", async () => {
  const board = mountBoard();
  const list = await screen.findByTestId("sidebar-project-list");
  const project = await within(list).findByTestId("project-row-repo:1111111111111111");
  const collapsed = project.querySelector('[aria-expanded="false"]');
  if (collapsed !== null) await board.user.click(collapsed);
  await board.user.click(await within(list).findByTestId("agent-open-m1:t1"));
  await board.user.click(await screen.findByRole("button", { name: /查看模型与账号额度/u }));
  await screen.findByRole("dialog", { name: "模型与用量" });
  expect(await watchCountdown(board, () => screen.getByRole("dialog", { name: "模型与用量" })), "中间没有重新取额度").toBe(0);
});
