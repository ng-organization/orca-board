// @vitest-environment happy-dom
// 输入框里打了一半的字、传好的图跟着那个 AI 走：切走再回来还在，也绝不跑到别的 AI 的输入框里；发出去了才清。
// 电脑（鼠标点左栏）、手机（手指点左上角抽屉，宽度也是手机的）两种视图跑同一张表。
// 改前：换 AI 时整个对话页重建，字和图存在对话页自己身上，跟着没了；发到一半切走，那次请求被掐掉、没人管结果。
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODER_ID, HELPER_ID, VIEWPORTS, registerDraftBoardHooks } from "../conversation/composer-draft-test-fixture.tsx";
import { backToBoardList, openBoardPage } from "../sidebar-tabs/open-board-page-test-fixture.ts";
import {
  attachImage,
  enterView,
  leaveView,
  mountUnsentBoard,
  pressSend,
  readComposer,
  signInAgain,
  signOut,
  typeInComposer,
} from "./unsent-drafts-test-fixture.tsx";

const CODER_DRAFT = "**结论。**先别合，等「全角标点」那几处改完，再看 PR 的 mixed 中英 text……";
const HELPER_DRAFT = "乙这边另起一句，别串过去。";

registerDraftBoardHooks();
afterEach(() => { cleanup(); leaveView(); });

async function expectComposerCleared(why: string): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId("composer-textarea"), why).toHaveProperty("value", ""); });
  expect(await readComposer(), why).toBe("");
}

describe.each(VIEWPORTS)("$name $width×$height：切走再回来", (view) => {
  beforeEach(() => { enterView(view); });

  it("甲、乙各打一段，来回切两趟：各是各的，一字不差", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(CODER_DRAFT);
    await board.open(HELPER_ID);
    expect(await readComposer(), "乙的输入框一开始是空的").toBe("");
    await typeInComposer(HELPER_DRAFT);

    const seen: string[] = [];
    for (const agentId of [CODER_ID, HELPER_ID, CODER_ID, HELPER_ID]) {
      await board.open(agentId);
      seen.push(await readComposer());
    }
    expect(seen).toEqual([CODER_DRAFT, HELPER_DRAFT, CODER_DRAFT, HELPER_DRAFT]);
  });

  it("甲带着字和一张传好的图：乙那边看不到图；回来字和图都在（再加一张又移掉，原来那张不受牵连），发出去带着这张图；发完再切一趟，输入框是空的", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(CODER_DRAFT);
    await attachImage("shot.png");
    await board.open(HELPER_ID);
    expect(await readComposer()).toBe("");
    expect(screen.queryByTestId("composer-image-strip"), "甲的图不许跑到乙这边").toBeNull();

    await board.open(CODER_ID);
    expect(await readComposer()).toBe(CODER_DRAFT);
    expect(screen.queryByTestId("composer-image-strip")?.textContent ?? "", "传好的图还在").toContain("shot.png");
    await attachImage("second.png");
    board.press(screen.getByRole("button", { name: "移除图片 second.png" }));
    await waitFor(() => { expect(screen.queryByRole("button", { name: "移除图片 second.png" })).toBeNull(); });
    expect(screen.queryByTestId("composer-image-strip")?.textContent ?? "", "移掉新加的，原来那张不受牵连").toContain("shot.png");
    await pressSend(board);
    await waitFor(() => { expect(board.sends.delivered).toHaveLength(1); });
    expect(board.sends.delivered[0]).toMatchObject({ agentId: CODER_ID, text: CODER_DRAFT, imageIds: ["img:1122334455667788"] });

    await expectComposerCleared("发出去了就清掉");
    await board.open(HELPER_ID);
    await board.open(CODER_ID);
    expect(await readComposer(), "发出去的字不许再冒出来").toBe("");
    expect(screen.queryByTestId("composer-image-strip")).toBeNull();
  });

  it("去看一眼设备页再回来：字还在", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(CODER_DRAFT);
    await openBoardPage(board.press, "devices");
    await waitFor(() => { expect(screen.queryByTestId("conversation-view")).toBeNull(); });

    // 手机的设备页拉不出列表，先点「对话」回列表；电脑左栏一直在，直接点那个 AI。
    if (view.name === "phone") await backToBoardList(board.press);
    await board.open(CODER_ID);
    expect(await readComposer()).toBe(CODER_DRAFT);
  });
});

describe.each(VIEWPORTS)("$name $width×$height：发出去、退出登录以后", (view) => {
  beforeEach(() => { enterView(view); });

  it("甲点了发送、后台还没回就切到乙，随后送到了：回来输入框是空的、能接着打字，这句话只送了一次", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(CODER_DRAFT);
    const release = board.sends.hold();
    await pressSend(board);
    await waitFor(() => { expect(board.sends.attempts).toHaveLength(1); });
    await board.open(HELPER_ID);
    release();
    await waitFor(() => { expect(board.sends.delivered).toHaveLength(1); });

    await board.open(CODER_ID);
    await expectComposerCleared("已经送到的字不许留在输入框里等人再发一遍");
    expect(await screen.findAllByText(CODER_DRAFT), "对话里看得到这句，只有一条").toHaveLength(1);
    await typeInComposer(HELPER_DRAFT);
    expect(new Set(board.sends.attempts.map((attempt) => attempt.messageId)).size).toBe(1);
  });

  it("退出登录再登录：甲、乙两边没发的字和图都没了", async () => {
    const board = mountUnsentBoard(view);
    await board.open(CODER_ID);
    await typeInComposer(CODER_DRAFT);
    await attachImage("shot.png");
    await board.open(HELPER_ID);
    await typeInComposer(HELPER_DRAFT);

    await signOut(board);
    await signInAgain(board);
    for (const agentId of [CODER_ID, HELPER_ID]) {
      await board.open(agentId);
      expect(await readComposer()).toBe("");
      expect(screen.queryByTestId("composer-image-strip")).toBeNull();
    }
  });
});
