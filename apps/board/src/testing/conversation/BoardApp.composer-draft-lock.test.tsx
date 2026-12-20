// @vitest-environment happy-dom
// 验收测试：#868 标准 5。对话页输入框里打了真实草稿还没发，进入锁定状态（翻到 previous_session 历史会话、
// 或所在机器 unreachable 不可达），输入框换成锁定横幅；再恢复到可输入状态，输入框原来的字一字不差还在。
// 手机 390×844、电脑 1280×800 都测。
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CODER_ID,
  REMOTE_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeAskCard,
  mountDraftBoard,
  openAgent,
  readComposerAfterCards,
  registerDraftBoardHooks,
  setViewport,
} from "./composer-draft-test-fixture.tsx";

/** 标准 1 点名的那种真实草稿：中文、全角标点、中英混排、不加空格的加粗。不含回车（回车会直接发出去）。 */
const REAL_DRAFT = "**结论。**后文接着测 API 接口，再看「全角标点」：逗号，顿号、问号？叹号！还有 PR 868 的 mixed 中英 text（括号）……";

const QID_ASK = "q:draft868lock001";

registerDraftBoardHooks();

async function typeDraftInto(agentId: string): Promise<void> {
  await openAgent(agentId);
  const textarea = await findComposerTextarea();
  await userEvent.setup().type(textarea, REAL_DRAFT);
  expect(textarea.value).toBe(REAL_DRAFT);
}

/** 从对话菜单翻到上一个（历史）会话，等锁定横幅出来。 */
async function openPreviousSession(): Promise<void> {
  fireEvent.click(screen.getByTestId("conversation-menu-trigger"));
  fireEvent.click(await screen.findByTestId("conversation-menu-sessions"));
  fireEvent.click(await screen.findByTestId("session-item-sess-old"));
  await screen.findByText("Previous session answer");
  await screen.findByTestId("composer-lock-banner");
}

describe.each(VIEWPORTS)("$name $width×$height", (viewport) => {
  beforeEach(() => { setViewport(viewport); });

  it("标准 5：锁定横幅来回切换——打了真实草稿没发，翻到 previous_session 历史会话（输入框换成锁定横幅），点「回到当前会话」后输入框原来的字一字不差", async () => {
    mountDraftBoard();
    await typeDraftInto(CODER_ID);

    await openPreviousSession();
    expect(screen.queryByTestId("composer-textarea")).toBeNull();
    fireEvent.click(screen.getByTestId("back-to-current-session-button"));

    expect(await readComposerAfterCards(), "composer draft must survive the lock banner").toBe(REAL_DRAFT);
  });

  it("标准 5：锁定横幅来回切换——打了真实草稿没发，AI 所在机器变成 unreachable 不可达（输入框换成锁定横幅），机器恢复可达后输入框原来的字一字不差", async () => {
    const board = mountDraftBoard();
    await typeDraftInto(REMOTE_ID);

    board.setReachable(REMOTE_ID, false);
    await screen.findByTestId("composer-lock-banner");
    await waitFor(() => { expect(screen.queryByTestId("composer-textarea")).toBeNull(); });
    board.setReachable(REMOTE_ID, true);

    expect(await readComposerAfterCards(), "composer draft must survive the lock banner").toBe(REAL_DRAFT);
  });

  it("标准 5：锁定横幅来回切换——打了真实草稿没发，AI 弹出答题卡期间翻到 previous_session 历史会话再回到当前会话、答题卡随后撤回，输入框原来的字一字不差", async () => {
    const board = mountDraftBoard();
    await typeDraftInto(CODER_ID);

    board.popCards(makeAskCard(QID_ASK, false));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    await openPreviousSession();
    fireEvent.click(screen.getByTestId("back-to-current-session-button"));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    board.dropCard(QID_ASK);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card and the lock banner").toBe(REAL_DRAFT);
  });
});
