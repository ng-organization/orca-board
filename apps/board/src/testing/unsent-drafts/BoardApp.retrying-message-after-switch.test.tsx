// @vitest-environment happy-dom
// 按了发送、还没送出去的那条消息（正在重试）：切到别的 AI 也接着试，回来还看得到、写的是真实状态，最后只送出一次。
// 电脑、手机两种视图跑同一张表。假后台跟真后台一样：核对看板以为的 AI 状态；同一个 messageId 只送一次。
// 改前：切走时重试直接停掉，消息从对话里消失，字也不还给输入框；第一次还没回就切走的，失败了没人管。
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { build, installHealthStub, resetBrowserState } from "../board-shell/foreground-version-update-test-fixture.tsx";
import { CODER_ID, HELPER_ID, VIEWPORTS, setViewport } from "../conversation/composer-draft-test-fixture.tsx";
import {
  backToCurrentSession,
  enterView,
  leaveView,
  letRetriesRun,
  mountUnsentBoard,
  openPreviousSession,
  pressSend,
  readComposer,
  signInAgain,
  signOut,
  typeInComposer,
  type UnsentBoard,
} from "./unsent-drafts-test-fixture.tsx";

const MESSAGE = "先把这条送过去：改完「全角标点」再合。";
const NEXT_DRAFT = "下一句还没想好";
const RETRYING = /重试中/u;
const FAILED = /未送出：/u;
/** 送到了：刚送到写「已送达」，对话记录里已经有这句就写「已读」。 */
const DELIVERED = /已送达|已读/u;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
  installHealthStub(build("b1"));
});

afterEach(() => {
  cleanup();
  leaveView();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setViewport({ width: 1024, height: 768 });
});

/** 对话里这条消息的气泡（带状态小字）；一条都没有、或者显示了两条，都算错。 */
function getMessageBubble(): HTMLElement {
  const texts = screen.queryAllByText(MESSAGE);
  expect(texts, "对话里这条消息要看得到，而且只有一条").toHaveLength(1);
  const bubble = texts[0]?.closest("article");
  if (!(bubble instanceof HTMLElement)) throw new Error("message bubble missing");
  return bubble;
}

async function expectBubbleStatus(status: RegExp): Promise<void> {
  await waitFor(() => { expect(getMessageBubble().textContent.replace(MESSAGE, "")).toMatch(status); });
}

/** 送到了，而且只有一次；从头到尾用的都是同一个 messageId。 */
const SENT_ONCE = { delivered: [MESSAGE], messageIdCount: 1 };

function readDelivery({ sends }: UnsentBoard): typeof SENT_ONCE {
  return {
    delivered: sends.delivered.map((message) => message.text),
    messageIdCount: new Set(sends.attempts.map((attempt) => attempt.messageId)).size,
  };
}

/** 在甲那儿发一句，后台没准备好，气泡写着「重试中」。 */
async function sendWhileDown(view: (typeof VIEWPORTS)[number]): Promise<UnsentBoard> {
  const board = mountUnsentBoard(view);
  await board.open(CODER_ID);
  await typeInComposer(MESSAGE);
  board.sends.link = "down";
  await pressSend(board);
  await expectBubbleStatus(RETRYING);
  return board;
}

describe.each(VIEWPORTS)("$name $width×$height：切走以后接着试", (view) => {
  beforeEach(() => { enterView(view); });

  it("切走再回来还没通：消息还在、写着重试中，后来打的下一句也在；通了以后送出一次", async () => {
    const board = await sendWhileDown(view);
    await typeInComposer(NEXT_DRAFT);
    await board.open(HELPER_ID);
    expect(screen.queryByText(MESSAGE), "甲的消息不许跑到乙的对话里").toBeNull();

    await board.open(CODER_ID);
    await expectBubbleStatus(RETRYING);
    expect(await readComposer()).toBe(NEXT_DRAFT);
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(readDelivery(board)).toEqual(SENT_ONCE);
    await expectBubbleStatus(DELIVERED);
    expect(await readComposer(), "送出的是上一句，正在打的不许清").toBe(NEXT_DRAFT);
  });

  it("人还在乙那儿时通了：不用等人回来就送出去；回来看到的是送到了，之后不再重发", async () => {
    const board = await sendWhileDown(view);
    await board.open(HELPER_ID);
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(readDelivery(board)).toEqual(SENT_ONCE);

    await board.open(CODER_ID);
    await expectBubbleStatus(DELIVERED);
    const attempts = board.sends.attempts.length;
    await letRetriesRun(10_000);
    expect(board.sends.attempts).toHaveLength(attempts);
  });

  it("切走期间甲从「有新回复」变成「在干活」：照甲此刻的状态接着试，送得出去", async () => {
    const board = await sendWhileDown(view);
    await board.open(HELPER_ID);
    act(() => { board.setStatus(CODER_ID, "working"); });
    await letRetriesRun(1_000);
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(readDelivery(board)).toEqual(SENT_ONCE);
  });
});

describe.each(VIEWPORTS)("$name $width×$height：没送成、第一次没回、点取消", (view) => {
  beforeEach(() => { enterView(view); });

  it("切走期间后台说送不了：回来这条还在，写着未送出，不写重试中，也不再试", async () => {
    const board = await sendWhileDown(view);
    await board.open(HELPER_ID);
    board.sends.link = "gone";
    await letRetriesRun(10_000);
    const attempts = board.sends.attempts.length;

    await board.open(CODER_ID);
    await expectBubbleStatus(FAILED);
    expect(getMessageBubble().textContent).not.toMatch(RETRYING);
    await letRetriesRun(10_000);
    expect(board.sends.attempts).toHaveLength(attempts);
    expect(board.sends.delivered).toEqual([]);
  });

  it("点了发送、第一次还没回就切走，随后回的是没准备好：接着试，送出一次；回来输入框是空的", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(MESSAGE);
    const release = board.sends.hold();
    await pressSend(board);
    await waitFor(() => { expect(board.sends.attempts).toHaveLength(1); });
    await board.open(HELPER_ID);
    board.sends.link = "down";
    release();
    await letRetriesRun(1_000);
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(readDelivery(board)).toEqual(SENT_ONCE);

    await board.open(CODER_ID);
    await expectBubbleStatus(DELIVERED);
    expect(await readComposer()).toBe("");
  });

  it("切走再回来点「取消」：这条没了，通了也不再送", async () => {
    const board = await sendWhileDown(view);
    await board.open(HELPER_ID);
    await board.open(CODER_ID);
    await expectBubbleStatus(RETRYING);
    board.press(within(getMessageBubble()).getByRole("button", { name: "取消" }));
    await waitFor(() => { expect(screen.queryByText(MESSAGE)).toBeNull(); });
    board.sends.link = "up";
    await letRetriesRun(20_000);
    expect(board.sends.delivered).toEqual([]);
  });
});

describe.each(VIEWPORTS)("$name $width×$height：翻历史会话、退出登录", (view) => {
  beforeEach(() => { enterView(view); });

  it("重试时翻到上一段历史会话再回来：消息还在，写着重试中；通了以后送出一次", async () => {
    const board = await sendWhileDown(view);
    await openPreviousSession(board);
    expect(screen.queryByText(MESSAGE), "历史会话里没有这条").toBeNull();
    await backToCurrentSession(board);
    await expectBubbleStatus(RETRYING);
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(readDelivery(board)).toEqual(SENT_ONCE);
  });

  it("退出登录：不再重试；再登录进来，对话里没有这条", async () => {
    const board = await sendWhileDown(view);
    await board.open(HELPER_ID);
    await signOut(board);
    await letRetriesRun(1_000);
    const attempts = board.sends.attempts.length;
    board.sends.link = "up";
    await letRetriesRun(20_000);
    expect(board.sends.attempts).toHaveLength(attempts);

    await signInAgain(board);
    await board.open(CODER_ID);
    await screen.findByTestId("block-assistant-b-reply");
    await letRetriesRun(10_000);
    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(board.sends.delivered).toEqual([]);
  });
});
