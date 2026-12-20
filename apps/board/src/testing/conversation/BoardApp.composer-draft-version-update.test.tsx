// @vitest-environment happy-dom
// 验收测试：#868 标准 6。对话页输入框里打了真实草稿还没发，AI 弹出 ask_user 或 approval 卡片把输入框换掉；
// 这时切到后台再切回来，服务器上有新构建号：看板不能当成「没草稿」自动刷新（刷新会把草稿冲掉），
// 要不自动刷新、顶上出「有新版本」提示条；卡片消失后输入框原来的字一字不差还在，期间始终没自动刷新。
// 改前：判断「有没有没发出去的字」只看输入框，卡片一出来输入框卸掉、报了「没草稿」，于是直接刷新。
// 手机 390×844 用手指点（pointer + touch 事件），电脑 1280×800 用鼠标点；都只碰外面看得到的东西。
import type { PendingQuestion } from "@orca-board/contract";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectStillNoReload } from "../board-shell/ask-draft-version-update-test-fixture.tsx";
import {
  build,
  expectStoragesFreeOf,
  findUpdateBanner,
  foregroundAndSettle,
  getBannerReloadButton,
  installHealthStub,
  resetBrowserState,
  tapWithFinger,
  waitForBaseline,
  type BannerCopy,
} from "../board-shell/foreground-version-update-test-fixture.tsx";
import {
  CODER_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeApprovalCard,
  makeAskCard,
  mountDraftBoard,
  openAgent,
  readComposerAfterCards,
  setViewport,
} from "./composer-draft-test-fixture.tsx";

/** 标准 1 点名的那种真实草稿：中文、全角标点、中英混排、不加空格的加粗。不含回车（回车会直接发出去）。 */
const REAL_DRAFT = "**结论。**后文接着测 API 接口，再看「全角标点」：逗号，顿号、问号？叹号！还有 PR 868 的 mixed 中英 text（括号）……";

const ZH_COPY: BannerCopy = { text: /新版本/u, button: /刷新/u };
const DRAFT_FRAGMENTS: readonly string[] = ["结论。", "接着测 API 接口", "全角标点"];

interface CardCase {
  readonly label: string;
  readonly card: PendingQuestion;
  readonly dockTestId: string;
}

const CARD_CASES: readonly CardCase[] = [
  { label: "ask_user 答题卡", card: makeAskCard("q:draft868vupask", false), dockTestId: "ask-user-dock-q:draft868vupask" },
  { label: "approval 审批卡", card: makeApprovalCard("q:draft868vupapp"), dockTestId: "approval-dock-q:draft868vupapp" },
];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
});

afterEach(() => {
  cleanup();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setViewport({ width: 1024, height: 768 });
});

describe.each(VIEWPORTS)("$name $width×$height", (viewport) => {
  beforeEach(() => { setViewport(viewport); });

  it.each(CARD_CASES)("标准 6：有未发草稿时前台更新保护不误失——打了真实草稿没发、AI 弹出 $label，切回页面发现新版本：不自动刷新、顶上出提示条；卡片消失后草稿一字不差、仍没自动刷新", async ({ card, dockTestId }) => {
    const health = installHealthStub(build("b1"));
    const board = mountDraftBoard();
    await openAgent(CODER_ID);
    const textarea = await findComposerTextarea();
    fireEvent.change(textarea, { target: { value: REAL_DRAFT } });
    expect(textarea.value).toBe(REAL_DRAFT);
    await waitForBaseline(health);

    board.popCards(card);
    await screen.findByTestId(dockTestId);
    await foregroundAndSettle(health, build("b2"), "visibilitychange");
    await expectStillNoReload(board.onReload);
    await findUpdateBanner(ZH_COPY);

    board.dropCard(card.id);
    board.resumeAgent(CODER_ID);
    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
    await expectStillNoReload(board.onReload);
    expectStoragesFreeOf(DRAFT_FRAGMENTS);
  });

  it.each(CARD_CASES)("标准 6：有未发草稿时前台更新保护不误失——$label 还在屏上时从后台恢复（pageshow）发现新版本，不自动刷新；点提示条里的刷新才刷新", async ({ card, dockTestId }) => {
    const health = installHealthStub(build("b1"));
    const board = mountDraftBoard();
    await openAgent(CODER_ID);
    fireEvent.change(await findComposerTextarea(), { target: { value: REAL_DRAFT } });
    await waitForBaseline(health);

    board.popCards(card);
    await screen.findByTestId(dockTestId);
    await foregroundAndSettle(health, build("b2"), "pageshow");
    await expectStillNoReload(board.onReload);
    const banner = await findUpdateBanner(ZH_COPY);

    const reload = getBannerReloadButton(banner, ZH_COPY);
    if (viewport.width < 1024) tapWithFinger(reload);
    else fireEvent.click(reload);
    await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
    expectStoragesFreeOf(DRAFT_FRAGMENTS);
  });
});
