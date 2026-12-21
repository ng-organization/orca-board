// @vitest-environment happy-dom
// #1049 验收测试 AC-1、AC-2：打开对话时，首屏请求（conversations.get）与实时连接（subscribeConversation）同时发出；
// 首屏返回前实时连接先推来的事件按 conversationSeq 回放：首屏之后的新事件不丢，首屏已含的旧事件不重复、不回退，顺序正确。
// 只经真实 BoardApp 入口测：首屏走假 fetch（GET /api/agents/:id/conversation），实时连接走假 conversationStreamAdapter，两边都能单独挂起。
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it } from "vitest";
import {
  appendEvent,
  findProjectToggle,
  makePage,
  readReplyBubbles,
  renderFastOpenBoard,
  replyBlock,
  updateEvent,
  warmUpConversationView,
  type FastOpenAgent,
} from "./conversation-fast-open-test-fixture.tsx";

beforeAll(async () => { await warmUpConversationView(); });

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

async function openAgentFromSidebar(user: ReturnType<typeof userEvent.setup>, agentId: string): Promise<void> {
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = findProjectToggle(list);
  if (toggle !== null) await user.click(toggle);
  await user.click(await within(list).findByTestId(`agent-open-${agentId}`));
}

it("[AC-1] 实时连接挂起、迟迟建不好时，首屏 conversations.get 已立即发出（不等连接建好）", async () => {
  const user = userEvent.setup({ delay: null });
  const agent: FastOpenAgent = { id: "m1:t11", name: "ac1-live-held" };
  const h = renderFastOpenBoard([agent], "zh-CN");
  h.streams.hold(agent.id);
  h.server.setPage(agent.id, makePage(agent.id, 1, [replyBlock("ac1a-r1", "首屏内容：**结论。**后文")]));

  await openAgentFromSidebar(user, agent.id);
  await waitFor(() => {
    expect(h.streams.liveCalls(agent.id).length, "打开对话应发起实时连接").toBeGreaterThan(0);
  });
  await waitFor(() => {
    expect(
      h.server.liveFirstScreenCalls(agent.id).length,
      "实时连接还挂着没建好，首屏 conversations.get 就应已发出",
    ).toBeGreaterThan(0);
  });
  const firstScreen = h.server.liveFirstScreenCalls(agent.id)[0];
  expect(firstScreen?.search.get("limit")).not.toBeNull();
  expect(h.streams.liveCalls(agent.id).length, "此时实时连接仍未建好").toBeGreaterThan(0);
});

it("[AC-1] 首屏 conversations.get 挂起不返回时，实时连接 subscribeConversation 也已同时发出", async () => {
  const user = userEvent.setup({ delay: null });
  const agent: FastOpenAgent = { id: "m1:t12", name: "ac1-first-screen-held" };
  const h = renderFastOpenBoard([agent], "zh-CN");
  h.server.hold(agent.id);

  await openAgentFromSidebar(user, agent.id);
  await waitFor(() => {
    expect(h.server.liveFirstScreenCalls(agent.id).length, "打开对话应发出首屏请求").toBeGreaterThan(0);
  });
  await waitFor(() => {
    expect(
      h.streams.liveCalls(agent.id).length,
      "首屏还没返回，实时连接也应已同时发出",
    ).toBeGreaterThan(0);
  });
  expect(h.server.liveFirstScreenCalls(agent.id).length, "首屏请求此时仍挂着").toBeGreaterThan(0);
  expect(screen.queryByTestId(/^block-assistant-/u)).toBeNull();
});

const AC2: FastOpenAgent = { id: "m1:t13", name: "ac2-replay" };
const B1 = "第一条：首屏里最早的回复，中英混排 first screen。";
const B2_FINAL = "第二条：**结论。**后文是最终版本，全角标点「完整」，逗号，句号。";
const B2_STALE = "第二条：旧版本草稿";
const B3 = "第三条：首屏已含的追加块（序号 3）。";
const B4_PARTIAL = "第四条：首屏之后的新增块，先到一半";
const B4_FINAL = "第四条：首屏之后的新增块，已写完整。Mixed English text stays intact.";
const B5 = "第五条：首屏之后的又一条新增块。";
const B6 = "第六条：首屏应用之后实时推来的新块。";

function firstScreenAtSeq3(): unknown {
  return makePage(AC2.id, 3, [replyBlock("ac2-b1", B1), replyBlock("ac2-b2", B2_FINAL), replyBlock("ac2-b3", B3)]);
}

function pushEventsBeforeFirstScreen(push: (seq: number, kind: "append" | "update", id: string, text: string) => void): void {
  push(2, "update", "ac2-b2", B2_STALE);
  push(3, "append", "ac2-b3", B3);
  push(4, "append", "ac2-b4", B4_PARTIAL);
  push(5, "update", "ac2-b4", B4_FINAL);
  push(6, "append", "ac2-b5", B5);
}

it("[AC-2] 首屏返回前实时连接先推来已含的旧序号事件和之后的新序号事件：首屏返回后新事件全在、旧事件不重复不回退、顺序正确", async () => {
  const user = userEvent.setup({ delay: null });
  const h = renderFastOpenBoard([AC2], "zh-CN");
  h.server.hold(AC2.id);
  h.streams.hold(AC2.id);

  await openAgentFromSidebar(user, AC2.id);
  await waitFor(() => {
    expect(h.server.liveFirstScreenCalls(AC2.id).length, "首屏请求与实时连接应同时在途").toBeGreaterThan(0);
    expect(h.streams.liveCalls(AC2.id).length, "首屏请求与实时连接应同时在途").toBeGreaterThan(0);
  });
  act(() => { h.streams.release(AC2.id); });
  pushEventsBeforeFirstScreen((seq, kind, id, text) => {
    const block = replyBlock(id, text);
    h.streams.push(AC2.id, kind === "append" ? appendEvent(AC2.id, seq, block) : updateEvent(AC2.id, seq, block));
  });
  await waitFor(() => {
    expect(h.streams.delivered(AC2.id), "首屏还没返回时，实时连接推来的 5 个事件应已被看板读到").toBe(5);
  });
  expect(h.server.liveFirstScreenCalls(AC2.id).length, "此时首屏请求仍挂着").toBeGreaterThan(0);

  act(() => { h.server.release(AC2.id, firstScreenAtSeq3()); });
  await waitFor(() => {
    expect(readReplyBubbles().map(([id]) => id)).toEqual([
      "block-assistant-ac2-b1", "block-assistant-ac2-b2", "block-assistant-ac2-b3",
      "block-assistant-ac2-b4", "block-assistant-ac2-b5",
    ]);
  });
  const texts = new Map(readReplyBubbles());
  expect(texts.get("block-assistant-ac2-b2")).toContain("后文是最终版本");
  expect(texts.get("block-assistant-ac2-b2"), "序号 2 的旧事件不能盖掉首屏里的最终版本").not.toContain("旧版本草稿");
  expect(texts.get("block-assistant-ac2-b4")).toContain("已写完整");
  expect(texts.get("block-assistant-ac2-b5")).toContain("又一条新增块");

  h.streams.push(AC2.id, appendEvent(AC2.id, 7, replyBlock("ac2-b6", B6)));
  await waitFor(() => {
    expect(readReplyBubbles().map(([id]) => id).at(-1)).toBe("block-assistant-ac2-b6");
  });
  expect(readReplyBubbles()).toHaveLength(6);
});
