// @vitest-environment happy-dom
// #1049 验收测试 AC-3：桌面宽屏鼠标点 A → B → A。切回 A 时 A 的新首屏请求挂着，页面立即显示 A 上一次的真实内容并标「更新中…」，
// 切成英文显示「Updating…」；新首屏带着更晚的新消息返回后，页面换成最新内容、提示消失。
// 缓存只在内存：全程不往 localStorage / sessionStorage 写对话内容；收到 401 UNAUTHORIZED 清掉登录后，重新配对再打开 A 不再显示旧内容。
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  findProjectToggle,
  makePage,
  ownerBlock,
  renderFastOpenBoard,
  replyBlock,
  warmUpConversationView,
  type FastOpenAgent,
  type FastOpenHarness,
} from "./conversation-fast-open-test-fixture.tsx";
import { switchBoardLocale } from "../../testing/sidebar-tabs/open-board-page-test-fixture.ts";

type User = ReturnType<typeof userEvent.setup>;

beforeAll(async () => { await warmUpConversationView(); });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

const A_OWNER = "先看一下 first screen 和 live 连接是不是同时发出？";
const A_REPLY =
  "**结论。**后文：切回这个 AI 时先显示上一次看过的一屏，再换成最新内容。中英混排 mixed English words，全角标点「引号」、逗号，句号。" +
  "这一段故意写得很长，用来模拟真实回复里的长段落：先说明为什么要并行发出首屏和实时连接，再说明为什么只放在内存里、不落盘，" +
  "最后说明收到 401 以后为什么要一并清掉，免得换了登录还看到上一次的内容。";
const A_NEW_REPLY = "新增回复：切回以后才返回的最新一条（序号 5）。";
const B_REPLY = "另一个 AI 的回复：这里是 B 的对话内容，English mixed in。";
const CONTENT_MARKERS: readonly string[] = ["first screen 和 live", "后文：切回这个 AI", "切回以后才返回的最新一条", "这里是 B 的对话内容"];

function pageA(agentId: string, withNewReply: boolean): unknown {
  const blocks = [ownerBlock("a-o1", A_OWNER), replyBlock("a-r1", A_REPLY)];
  return makePage(agentId, withNewReply ? 5 : 3, withNewReply ? [...blocks, replyBlock("a-r2", A_NEW_REPLY)] : blocks);
}

async function openAgentFromSidebar(user: User, agentId: string): Promise<void> {
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = findProjectToggle(list);
  if (toggle !== null) await user.click(toggle);
  await user.click(await within(list).findByTestId(`agent-open-${agentId}`));
}

async function visitAThenB(h: FastOpenHarness, user: User, a: FastOpenAgent, b: FastOpenAgent): Promise<void> {
  h.server.setPage(a.id, pageA(a.id, false));
  h.server.setPage(b.id, makePage(b.id, 2, [replyBlock("b-r1", B_REPLY)]));
  await openAgentFromSidebar(user, a.id);
  await waitFor(() => { expect(screen.getByTestId("block-assistant-a-r1").textContent).toContain("后文：切回这个 AI"); });
  await openAgentFromSidebar(user, b.id);
  await waitFor(() => { expect(screen.getByTestId("block-assistant-b-r1").textContent).toContain("这里是 B 的对话内容"); });
  expect(screen.queryByTestId("block-assistant-a-r1")).toBeNull();
}

function expectLastSeenAContent(): void {
  const reply = screen.getByTestId("block-assistant-a-r1");
  expect(reply.textContent).toContain("后文：切回这个 AI 时先显示上一次看过的一屏");
  expect(reply.textContent).toContain("全角标点「引号」、逗号，句号。");
  expect(Array.from(reply.querySelectorAll("strong"), (el) => el.textContent)).toContain("结论。");
  expect(screen.getByTestId("block-owner-a-o1").textContent).toContain("first screen 和 live 连接");
  expect(screen.queryByTestId("block-assistant-b-r1")).toBeNull();
}

function readStorageValues(): readonly string[] {
  const values: string[] = [];
  for (const store of [globalThis.localStorage, globalThis.sessionStorage]) {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key !== null) values.push(`${key}=${store.getItem(key) ?? ""}`);
    }
  }
  return values;
}

function expectNoConversationTextStored(setItemCalls: readonly (readonly unknown[])[]): void {
  const written = [...setItemCalls.map((args) => args.map(String).join("=")), ...readStorageValues()];
  for (const marker of CONTENT_MARKERS) {
    expect(written.filter((entry) => entry.includes(marker)), `对话内容「${marker}」不得写进 localStorage / sessionStorage`).toEqual([]);
  }
}

it("[AC-3] 桌面 A → B → A：切回 A 瞬间先显示 A 上次的真实内容并标「更新中…」，切成英文为「Updating…」；新首屏返回后换成最新内容且提示消失，不写 localStorage/sessionStorage", async () => {
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
  const user = userEvent.setup({ delay: null });
  const a: FastOpenAgent = { id: "m1:t31", name: "ac3-alpha" };
  const b: FastOpenAgent = { id: "m1:t32", name: "ac3-beta" };
  const h = renderFastOpenBoard([a, b], "zh-CN");
  await visitAThenB(h, user, a, b);

  h.server.hold(a.id);
  const firstScreensBefore = h.server.firstScreenCalls(a.id).length;
  await openAgentFromSidebar(user, a.id);
  await waitFor(() => {
    expectLastSeenAContent();
    expect(screen.getAllByText(/更新中/u).length, "切回 A 时应立即可见「更新中…」").toBeGreaterThan(0);
  }, { timeout: 100 });
  await waitFor(() => { expect(h.server.firstScreenCalls(a.id).length, "切回 A 应重新读首屏").toBeGreaterThan(firstScreensBefore); });

  await switchBoardLocale((el) => user.click(el));
  expect(screen.getAllByText(/Updating/iu).length, "英文下提示为「Updating…」").toBeGreaterThan(0);
  expect(screen.queryByText(/更新中/u)).toBeNull();
  expectLastSeenAContent();

  act(() => { h.server.release(a.id, pageA(a.id, true)); });
  await waitFor(() => { expect(screen.getByTestId("block-assistant-a-r2").textContent).toContain("切回以后才返回的最新一条"); });
  expect(screen.getByTestId("block-assistant-a-r1").textContent).toContain("后文：切回这个 AI");
  await waitFor(() => { expect(screen.queryByText(/Updating/iu), "新首屏返回后「Updating…」应消失").toBeNull(); });
  expect(screen.queryByText(/更新中/u)).toBeNull();
  expectNoConversationTextStored(setItemSpy.mock.calls);
});

it("[AC-3] 收到 UNAUTHORIZED（401）清掉登录后，重新配对再打开 A：不再显示上次缓存的 A 内容", async () => {
  const user = userEvent.setup({ delay: null });
  const a: FastOpenAgent = { id: "m1:t33", name: "ac3-alpha-401" };
  const b: FastOpenAgent = { id: "m1:t34", name: "ac3-beta-401" };
  const h = renderFastOpenBoard([a, b], "zh-CN");
  await visitAThenB(h, user, a, b);

  act(() => { h.rejectBoardWithUnauthorized(); });
  await screen.findByTestId("auth-required");
  h.pushHash("#code=otc_reauth_after_401_1049");
  await waitFor(() => { expect(h.credentialStore.read()).toBe("tok-after-401"); });

  h.server.hold(a.id);
  const firstScreensBefore = h.server.firstScreenCalls(a.id).length;
  await openAgentFromSidebar(user, a.id);
  await screen.findByTestId("conversation-view");
  await waitFor(() => { expect(h.server.firstScreenCalls(a.id).length, "重新打开 A 应重新读首屏").toBeGreaterThan(firstScreensBefore); });
  expect(screen.queryByTestId("block-assistant-a-r1"), "401 之后不能再显示旧缓存的 A 内容").toBeNull();
  expect(screen.queryByTestId("block-owner-a-o1")).toBeNull();
  expect(document.body.textContent).not.toContain("后文：切回这个 AI");

  act(() => { h.server.release(a.id, pageA(a.id, true)); });
  await waitFor(() => { expect(screen.getByTestId("block-assistant-a-r2").textContent).toContain("切回以后才返回的最新一条"); });
});
