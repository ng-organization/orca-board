// @vitest-environment happy-dom
// 验收测试：#856 AC-2「信号不残留」。提问卡自由回答框先打了字（切回页面 → 不自动刷新、出提示条），
// 之后把字删光、只剩空格、提交了回答、或者卡被别处答掉卸下（消息输入框也是空的），再切回页面又有新构建号 → 恢复自动刷新。
// 每条都先走一遍「打了字 → 不刷新」，所以改前在第一步就红；改后第二步守的是「草稿信号跟着输入框走，不粘住」。
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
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
  findUpdateBanner,
  foregroundAndSettle,
  installHealthStub,
  resetBrowserState,
  waitForBaseline,
  type BannerCopy,
  type HealthStub,
} from "./foreground-version-update-test-fixture.tsx";

const ZH_COPY: BannerCopy = { text: /新版本/u, button: /刷新/u };
const QID = "q:ask856reset01";
const ZH_FREE_TEXT = "先保留现状，下午再改";

const SINGLE_ITEM = {
  header: "Plan", question: "这个改动现在就动手吗？", multiSelect: false, allowFreeText: true,
  options: [{ label: "现在就改", recommended: true }, { label: "先不动" }],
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

interface Scene {
  readonly health: HealthStub;
  readonly server: AskServerState;
  readonly board: ReturnType<typeof mountAskBoard>;
}

/** 第一步：卡里打了字没提交，切回页面 /health 回 b2 → 不自动刷新、出提示条。 */
async function typeAndHoldBackReload(): Promise<Scene> {
  const health = installHealthStub(build("b1"));
  const server: AskServerState = { questions: [makeAskQuestion(QID, [SINGLE_ITEM])], answers: [] };
  const board = mountAskBoard("zh-CN", server);
  await openCoderAskDock(QID);
  typeFreeText(QID, ZH_FREE_TEXT);
  await waitForBaseline(health);
  await foregroundAndSettle(health, build("b2"), "visibilitychange");
  await expectStillNoReload(board.onReload);
  await findUpdateBanner(ZH_COPY);
  return { health, server, board };
}

/** 第二步：再切回页面 /health 回 b3 → 这回该自动刷新，而且只刷一次。 */
async function expectAutoReloadOnNextReturn(health: HealthStub, onReload: Mock<() => void>): Promise<void> {
  await foregroundAndSettle(health, build("b3"), "pageshow");
  await waitFor(() => { expect(onReload, "没有没发出去的字了，切回页面该恢复自动刷新").toHaveBeenCalledTimes(1); });
}

/** 提问卡已卸下，底下换回消息输入框，里面没有字（AI 还在等回答时输入框可能是锁着的，锁着也算空）。 */
async function expectDockGoneAndComposerEmpty(): Promise<void> {
  await waitFor(() => { expect(screen.queryByTestId(`ask-user-dock-${QID}`)).toBeNull(); });
  const composer = await screen.findByTestId("message-composer");
  const typed = within(composer).queryAllByRole("textbox")
    .map((box) => (box instanceof HTMLInputElement || box instanceof HTMLTextAreaElement ? box.value : ""));
  expect(typed.filter((value) => value !== "")).toEqual([]);
  expect(screen.queryAllByText(ZH_FREE_TEXT)).toEqual([]);
}

it("AC-2：自由回答框打了字（切回不刷新）后把字删光，再切回页面 /health 回 b3 → 恢复自动刷新", async () => {
  const { health, board } = await typeAndHoldBackReload();
  typeFreeText(QID, "");
  expect(getFreeTextBox(QID).value).toBe("");
  await expectAutoReloadOnNextReturn(health, board.onReload);
});

it("AC-2：自由回答框打了字（切回不刷新）后改成只剩空格（半角空格夹全角空格），再切回页面 /health 回 b3 → 恢复自动刷新", async () => {
  const { health, board } = await typeAndHoldBackReload();
  typeFreeText(QID, "  \u3000 ");
  expect(getFreeTextBox(QID).value.trim()).toBe("");
  await expectAutoReloadOnNextReturn(health, board.onReload);
});

it("AC-2：自由回答框打了字（切回不刷新）后点「提交」，服务器收到这句回答、卡卸下、消息输入框是空的，再切回页面 /health 回 b3 → 恢复自动刷新", async () => {
  const { health, server, board } = await typeAndHoldBackReload();
  const submit = screen.getByTestId(`question-submit-ask-${QID}`);
  await waitFor(() => { expect(submit.hasAttribute("disabled")).toBe(false); });
  fireEvent.click(submit);
  await waitFor(() => { expect(server.answers).toHaveLength(1); });
  expect(JSON.stringify(server.answers[0]?.body)).toContain(ZH_FREE_TEXT);
  await expectDockGoneAndComposerEmpty();
  expect(board.onReload).not.toHaveBeenCalled();
  await expectAutoReloadOnNextReturn(health, board.onReload);
});

it("AC-2：自由回答框打了字（切回不刷新）后这道题在别处被答掉、卡带着没提交的字卸下，消息输入框是空的，再切回页面 /health 回 b3 → 恢复自动刷新", async () => {
  const { health, server, board } = await typeAndHoldBackReload();
  expect(getFreeTextBox(QID).value).toBe(ZH_FREE_TEXT);
  server.questions = [];
  board.pushQuestionsChanged();
  await expectDockGoneAndComposerEmpty();
  expect(server.answers).toEqual([]);
  await expectAutoReloadOnNextReturn(health, board.onReload);
});
