// @vitest-environment happy-dom
// 看板发现新版会自己刷新页面。任何一个 AI 那儿还有没发出去的东西，都不许自动刷新，不只看眼下打开的这个；
// 都清空了（或那道题已经没了）照常刷新。电脑、手机两种视图跑同一张表。
// 正在重试的消息也算没发出去的：送到了才放行；最后没送成、还留在对话里的，也一直挡着，
// 只出手动更新的提示，人自己点才换（页面上没有重发，自动一刷，原话就没了）。
// 改前：只记着眼下打开的对话有没有草稿，切到乙就当成「没有草稿」，回到页面直接刷新，甲那儿打的字全没了；
// 正在重试的消息因为输入框已经清空，也当成「没有草稿」，一刷新就没了。
import type { AgentId } from "@orca-board/contract";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectStillNoReload } from "../board-shell/ask-draft-version-update-test-fixture.tsx";
import {
  build,
  findUpdateBanner,
  foregroundAndSettle,
  getBannerReloadButton,
  installHealthStub,
  resetBrowserState,
  waitForBaseline,
  type HealthStub,
} from "../board-shell/foreground-version-update-test-fixture.tsx";
import { CODER_ID, HELPER_ID, VIEWPORTS, setViewport } from "../conversation/composer-draft-test-fixture.tsx";
import {
  attachImage,
  enterView,
  leaveView,
  makeTwoStepCard,
  letRetriesRun,
  mountUnsentBoard,
  pressSend,
  typeInAskCard,
  typeInComposer,
  withFirstQuestion,
  type UnsentBoard,
} from "./unsent-drafts-test-fixture.tsx";

const QID = "q:unsentreload01";
const DRAFT = "甲这边打了一半，别刷掉";
const NOTHING_LEFT = "没有没发出去的东西了，该照常刷新";
const ZH_COPY = { text: /新版本/u, button: /刷新/u };

interface DraftKind {
  readonly name: string;
  readonly put: (board: UnsentBoard) => Promise<void>;
  readonly clear: () => void;
}

interface HoldBackCase {
  readonly view: (typeof VIEWPORTS)[number];
  readonly put: DraftKind["put"];
  readonly viewing?: AgentId;
  readonly owner?: AgentId;
}

async function fillAskCard(board: UnsentBoard): Promise<void> {
  act(() => { board.popCards(makeTwoStepCard(QID)); });
  await screen.findByTestId(`ask-user-dock-${QID}`);
  typeInAskCard(QID, DRAFT);
}

/** 点了发送，后台没准备好：输入框清空了，消息在对话里写着「重试中」。 */
async function sendWhileDown(board: UnsentBoard): Promise<void> {
  await typeInComposer(DRAFT);
  board.sends.link = "down";
  await pressSend(board);
  await screen.findByText(/重试中/u);
}

const DRAFT_KINDS: readonly DraftKind[] = [
  {
    name: "输入框里的字",
    put: () => typeInComposer(DRAFT),
    clear: () => { fireEvent.change(screen.getByTestId("composer-textarea"), { target: { value: "" } }); },
  },
  {
    name: "一张传好的图",
    put: () => attachImage("shot.png"),
    clear: () => { fireEvent.click(screen.getByRole("button", { name: "移除图片 shot.png" })); },
  },
  { name: "答题卡里的自由回答", put: fillAskCard, clear: () => { typeInAskCard(QID, ""); } },
];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
});

afterEach(() => {
  cleanup();
  leaveView();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setViewport({ width: 1024, height: 768 });
});

/** 甲（owner）那儿留下草稿，人切到乙（viewing）；这时回到页面、后台换了新版：不许自动刷新，只出提示条。 */
async function leaveDraftAndHoldBack(
  { view, put, viewing = HELPER_ID, owner = CODER_ID }: HoldBackCase,
): Promise<{ readonly board: UnsentBoard; readonly health: HealthStub }> {
  const health = installHealthStub(build("b1"));
  const board = mountUnsentBoard(view);
  await waitForBaseline(health);
  await board.open(owner);
  await put(board);
  if (viewing !== owner) await board.open(viewing);
  await foregroundAndSettle(health, build("b2"));
  await expectStillNoReload(board.onReload);
  await findUpdateBanner(ZH_COPY);
  return { board, health };
}

describe.each(VIEWPORTS)("$name $width×$height", (view) => {
  beforeEach(() => { enterView(view); });

  it.each(DRAFT_KINDS)("甲那儿有$name、人在乙那儿：不自动刷新；回甲清空再到乙，照常刷新", async ({ put, clear }) => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put });
    await board.open(CODER_ID);
    clear();
    await board.open(HELPER_ID);
    await foregroundAndSettle(health, build("b3"), "pageshow");
    await waitFor(() => { expect(board.onReload, NOTHING_LEFT).toHaveBeenCalledTimes(1); });
  });

  it.each([
    { where: "人在乙那儿", viewing: HELPER_ID },
    { where: "人就在甲这儿", viewing: CODER_ID },
  ])("甲有一条正在重试、$where：不自动刷新；送到了，照常刷新", async ({ viewing }) => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put: sendWhileDown, viewing });
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(board.sends.delivered.map((message) => message.text)).toEqual([DRAFT]);
    await foregroundAndSettle(health, build("b3"), "pageshow");
    await waitFor(() => { expect(board.onReload, NOTHING_LEFT).toHaveBeenCalledTimes(1); });
  });

  it.each([
    { name: "甲", owner: CODER_ID, other: HELPER_ID },
    { name: "乙", owner: HELPER_ID, other: CODER_ID },
  ])("$name 有一条最后没送成：看过了、切到别处再回来，都不自动刷新，只出手动更新的提示；人自己点了才刷新", async ({ owner, other }) => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put: sendWhileDown, viewing: other, owner });
    board.sends.link = "gone";
    await letRetriesRun(10_000);
    for (const agentId of [other, owner, other, owner]) {
      await board.open(agentId);
      await foregroundAndSettle(health, build("b3"));
      await expectStillNoReload(board.onReload);
    }
    expect((await screen.findByText(/未送出：/u)).closest("article")?.textContent, "原话还在，抄得走").toContain(DRAFT);

    board.press(getBannerReloadButton(await findUpdateBanner(ZH_COPY), ZH_COPY));
    await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  });

  it("甲那道题填了一半、人在乙那儿，题在别处答掉了：它的草稿跟着没了，照常刷新", async () => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put: fillAskCard });
    act(() => { board.dropCard(QID); board.resumeAgent(CODER_ID); });
    await foregroundAndSettle(health, build("b3"), "pageshow");
    await waitFor(() => { expect(board.onReload, NOTHING_LEFT).toHaveBeenCalledTimes(1); });
  });

  it("甲那道题填了一半、人在乙那儿，换成同题号、题面不一样的另一道：旧草稿跟着没了，照常刷新", async () => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put: fillAskCard });
    act(() => { board.dropCard(QID); board.popCards(withFirstQuestion(makeTwoStepCard(QID), "Delete the old branch too?")); });
    await foregroundAndSettle(health, build("b3"), "pageshow");
    await waitFor(() => { expect(board.onReload, NOTHING_LEFT).toHaveBeenCalledTimes(1); });
  });

  it("甲那道题填了一半、人在乙那儿，甲整个走了：它的草稿跟着没了，照常刷新", async () => {
    const { board, health } = await leaveDraftAndHoldBack({ view, put: fillAskCard });
    act(() => { board.removeAgent(CODER_ID); board.dropCard(QID); });
    await foregroundAndSettle(health, build("b3"), "pageshow");
    await waitFor(() => { expect(board.onReload, NOTHING_LEFT).toHaveBeenCalledTimes(1); });
  });
});
