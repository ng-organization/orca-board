// @vitest-environment happy-dom
// 验收测试：#856 AC-2（照决定第 88 条）。提问卡（ask_user）的自由回答框里打了字、还没提交，切走再切回页面时
// 服务器上有新构建号：不自动刷新、打的字原样还在、顶上出「有新版本」提示条，点提示条里的刷新才刷新；打的字不落盘。
// 改前：判断「有没发出去的字」只看消息输入框和引用，提问卡一出来消息输入框就让位卸掉了，于是被当成没草稿直接刷新。
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  expectStillNoReload,
  getFreeTextBox,
  makeAskQuestion,
  mountAskBoard,
  openCoderAskDock,
  typeFreeText,
  type AskServerState,
} from "./ask-draft-version-update-test-fixture.tsx";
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
} from "./foreground-version-update-test-fixture.tsx";

const ZH_COPY: BannerCopy = { text: /新版本/u, button: /刷新/u };
const EN_COPY: BannerCopy = { text: /new version/iu, button: /reload/iu };
const QID_SINGLE = "q:ask856single";
const QID_MULTI = "q:ask856multi01";
const ZH_FREE_TEXT = "先保留现状，下午再改";
const EN_FREE_TEXT = "Keep it as is for now, I will fix it this afternoon";
const ZH_STEP0_TEXT = "第一题先按现状来，别动接口";

const SINGLE_ITEM = {
  header: "Plan", question: "这个改动现在就动手吗？", multiSelect: false, allowFreeText: true,
  options: [{ label: "现在就改", recommended: true }, { label: "先不动" }],
};
const SECOND_ITEM = {
  header: "Scope", question: "顺手要改哪些地方？", multiSelect: true, allowFreeText: true,
  options: [{ label: "看板" }, { label: "服务器" }],
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
});

afterEach(() => {
  cleanup();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function singleQuestionServer(): AskServerState {
  return { questions: [makeAskQuestion(QID_SINGLE, [SINGLE_ITEM])], answers: [] };
}

it("AC-2：中文界面，提问卡自由回答框打了「先保留现状，下午再改」没提交，切回页面 /health 回 b2 → 不自动刷新、打的字原样、顶上出提示条；手指点「刷新看板」→ 刷新；打的字始终不落盘", async () => {
  const health = installHealthStub(build("b1"));
  const server = singleQuestionServer();
  const board = mountAskBoard("zh-CN", server);
  await openCoderAskDock(QID_SINGLE);
  typeFreeText(QID_SINGLE, ZH_FREE_TEXT);
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "visibilitychange");
  await expectStillNoReload(board.onReload);
  const banner = await findUpdateBanner(ZH_COPY);
  expect(getFreeTextBox(QID_SINGLE).value).toBe(ZH_FREE_TEXT);
  expect(server.answers).toEqual([]);
  expectStoragesFreeOf(["先保留现状", "下午再改"]);

  tapWithFinger(getBannerReloadButton(banner, ZH_COPY));
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
  expectStoragesFreeOf(["先保留现状", "下午再改"]);
});

it("AC-2：英文界面，提问卡自由回答框打了英文短句没提交，从后台恢复（pageshow）时 /health 回 b2 → 不自动刷新、打的字原样、顶上出英文提示条；鼠标点 Reload → 刷新", async () => {
  const user = userEvent.setup({ advanceTimers: (ms) => { vi.advanceTimersByTime(ms); } });
  const health = installHealthStub(build("b1"));
  const server = singleQuestionServer();
  const board = mountAskBoard("en", server);
  await openCoderAskDock(QID_SINGLE);
  typeFreeText(QID_SINGLE, EN_FREE_TEXT);
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "pageshow");
  await expectStillNoReload(board.onReload);
  const banner = await findUpdateBanner(EN_COPY);
  expect(getFreeTextBox(QID_SINGLE).value).toBe(EN_FREE_TEXT);
  expectStoragesFreeOf(["Keep it as is", "this afternoon"]);

  await user.click(getBannerReloadButton(banner, EN_COPY));
  await waitFor(() => { expect(board.onReload).toHaveBeenCalledTimes(1); });
});

it("AC-2：一张卡两道题，第一题自由回答打了字、点「下一题」翻到第二题（第一题的框已不在屏上）还没提交，切回页面 /health 回 b2 → 不自动刷新、顶上出提示条；翻回第一题打的字原样", async () => {
  const health = installHealthStub(build("b1"));
  const server: AskServerState = { questions: [makeAskQuestion(QID_MULTI, [SINGLE_ITEM, SECOND_ITEM])], answers: [] };
  const board = mountAskBoard("zh-CN", server);
  await openCoderAskDock(QID_MULTI);
  typeFreeText(QID_MULTI, ZH_STEP0_TEXT);
  const next = screen.getByTestId(`question-next-ask-${QID_MULTI}`);
  await waitFor(() => { expect(next.hasAttribute("disabled")).toBe(false); });
  fireEvent.click(next);
  await waitFor(() => { expect(screen.getByTestId(`question-submit-ask-${QID_MULTI}`)).toBeTruthy(); });
  expect(getFreeTextBox(QID_MULTI).value).toBe("");
  await waitForBaseline(health);

  await foregroundAndSettle(health, build("b2"), "visibilitychange");
  await expectStillNoReload(board.onReload);
  await findUpdateBanner(ZH_COPY);
  expect(server.answers).toEqual([]);
  expectStoragesFreeOf(["第一题先按现状来", "别动接口"]);

  fireEvent.click(screen.getByTestId(`question-prev-ask-${QID_MULTI}`));
  await waitFor(() => { expect(getFreeTextBox(QID_MULTI).value).toBe(ZH_STEP0_TEXT); });
  expect(board.onReload).not.toHaveBeenCalled();
});
