// @vitest-environment happy-dom
// 验收：对话页上「没查到」写清原因、跟「还没有对话内容」分得开；旧对话顶上写「可能不是最新的」；故障过去后自己变回来。
// 真的 BoardApp，假的接口和实时推送。
import { ConversationEventSchema } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it } from "vitest";
import {
  findAgentList, findProjectToggle, makePage, ownerBlock, renderFastOpenBoard, replyBlock, warmUpConversationView, type FastOpenHarness,
} from "../../conversation/session/conversation-fast-open-test-fixture.tsx";
import { INTERNAL_TEXT_RE, NOT_FOUND_REASONS, OUTDATED_REASONS, inBothLocales } from "./unknown-reason-test-fixture.ts";

const AGENT = { id: "m1:t1", name: "worker-a" };
const REPLY = "已经查完三处日志，下一步改重试的写法。";
const TITLE = { "zh-CN": "找不到这段对话的记录", en: "Could not find conversation record" } as const;
const NEVER_SPOKE_RE = /暂无对话内容|还没有对话内容|还没说过话|No conversation yet|has not spoken yet/u;
const OUTDATED_RE = { "zh-CN": /可能不是最新/u, en: /latest|up to date|up-to-date|outdated|out of date/iu } as const;

beforeAll(async () => { await warmUpConversationView(); });
afterEach(() => { cleanup(); globalThis.localStorage.clear(); });

const cleanPage = (seq: number): object => Object.assign({}, makePage(AGENT.id, seq, [ownerBlock("o1", "进度怎么样"), replyBlock("r1", REPLY)]));
const outdatedPage = (reason: string): object => ({ ...cleanPage(3), possiblyOutdated: { reason } });
const emptyPage = (extra: object): object => ({
  ...cleanPage(3), mode: "empty", sessionId: null, blocks: [], ...extra,
});
const notFoundPage = (reason: string): object => emptyPage({ emptyReason: "session_not_found", unknownReason: reason });

async function openWith(page: object, locale: Locale): Promise<FastOpenHarness> {
  const user = userEvent.setup({ delay: null });
  const h = renderFastOpenBoard([AGENT], locale);
  h.server.setPage(AGENT.id, page);
  await screen.findByTestId(/^(?:sidebar-)?project-list$/u);
  const list = findAgentList();
  const toggle = findProjectToggle(list);
  if (toggle !== null) await user.click(toggle);
  await user.click(await within(list).findByTestId(`agent-open-${AGENT.id}`));
  return h;
}

/** 后台说「重取一次」，这时接口已经是新的一页。 */
function pushReload(h: FastOpenHarness, page: object): void {
  h.server.setPage(AGENT.id, page);
  act(() => {
    h.streams.push(AGENT.id, ConversationEventSchema.parse({
      kind: "conversation_reset", seq: 4, serverTime: "2026-12-20T09:01:00.000Z", agentId: AGENT.id, reason: "resync", sessionId: null,
    }));
  });
}

async function emptyStateText(): Promise<string> {
  return (await screen.findByTestId("conversation-empty")).textContent;
}

it.each(inBothLocales(NOT_FOUND_REASONS))("[页面] 没查到 $reason（$locale）：标题照旧，下面写的是这个原因，不说成没说过话", async ({ reason, locale }) => {
  await openWith(notFoundPage(reason === "missing_pid" ? "transcript_missing" : "missing_pid"), locale);
  const otherReasonText = await emptyStateText();
  cleanup();
  await openWith(notFoundPage(reason), locale);
  const text = await emptyStateText();
  expect(text, "换一个原因，写的话也要换").not.toBe(otherReasonText);
  expect(text).toContain(TITLE[locale]);
  expect(text).not.toMatch(NEVER_SPOKE_RE);
  expect(text).not.toMatch(INTERNAL_TEXT_RE);
});

it("[页面] 不同的原因写的是不同的话", async () => {
  const seen: string[] = [];
  for (const reason of NOT_FOUND_REASONS) {
    await openWith(notFoundPage(reason), "zh-CN");
    seen.push(await emptyStateText());
    cleanup();
  }
  expect(new Set(seen).size, seen.join("\n")).toBe(NOT_FOUND_REASONS.length);
});

it("[照旧][页面] 真没说过话的还是「还没有对话内容」", async () => {
  await openWith(emptyPage({ emptyReason: "no_messages" }), "zh-CN");
  const text = await emptyStateText();
  expect(text).toContain("暂无对话内容");
  expect(text).not.toContain(TITLE["zh-CN"]);
});

it.each(inBothLocales(OUTDATED_REASONS))("[页面] 顶着旧对话 $reason（$locale）：对话照样显示，写可能不是最新的", async ({ reason, locale }) => {
  await openWith(outdatedPage(reason), locale);
  expect((await screen.findByTestId("block-assistant-r1")).textContent).toContain(REPLY);
  const notice = await screen.findByText(OUTDATED_RE[locale]);
  expect(notice.textContent).not.toMatch(INTERNAL_TEXT_RE);
  expect(screen.queryByTestId("conversation-empty")).toBeNull();
});

it("[页面] 旧对话顶上的提示带原因：换一个原因，提示的字也换", async () => {
  const h = await openWith(outdatedPage("local_probe_failed"), "zh-CN");
  await screen.findByText(OUTDATED_RE["zh-CN"]);
  const before = screen.getByTestId("conversation-view").textContent;
  pushReload(h, { ...outdatedPage("remote_exec_timeout"), conversationSeq: 4 });
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).not.toBe(before); });
  expect(screen.getByText(OUTDATED_RE["zh-CN"])).toBeTruthy();
});

it("[照旧][页面] 对话是最新的，不写可能不是最新的", async () => {
  await openWith(cleanPage(3), "zh-CN");
  await screen.findByTestId("block-assistant-r1");
  expect(screen.queryByText(OUTDATED_RE["zh-CN"])).toBeNull();
});

it("[照旧][恢复][页面] 查不到的原因过去以后，不刷新页面就换成对话", async () => {
  const h = await openWith(notFoundPage("registration_not_found"), "zh-CN");
  expect(await emptyStateText()).toContain(TITLE["zh-CN"]);
  pushReload(h, cleanPage(4));
  expect((await screen.findByTestId("block-assistant-r1")).textContent).toContain(REPLY);
  expect(screen.queryByTestId("conversation-empty")).toBeNull();
});

it("[恢复][页面] 旧对话顶上那句「可能不是最新的」，故障过去以后自己消失", async () => {
  const h = await openWith(outdatedPage("local_probe_failed"), "zh-CN");
  await screen.findByText(OUTDATED_RE["zh-CN"]);
  pushReload(h, cleanPage(4));
  await waitFor(() => { expect(screen.queryByText(OUTDATED_RE["zh-CN"])).toBeNull(); });
  expect(screen.getByTestId("block-assistant-r1").textContent).toContain(REPLY);
});
