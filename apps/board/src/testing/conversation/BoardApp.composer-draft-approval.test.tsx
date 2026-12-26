// @vitest-environment happy-dom
// 验收测试：#868 标准 3、4。对话页输入框里打了真实草稿还没发：
// 标准 3：AI 弹出 approval 审批卡，点「允许一次」或「拒绝」让卡片消失后，输入框原来的字一字不差还在；
// 标准 4：先 approval 再切到 ask_user（或反过来），所有卡片都消失后，输入框原来的字一字不差还在。
// 手机 390×844、电脑 1280×800 都测。
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { advancePastDockCardSwapGuard } from "./board-questions-test-fixture.ts";
import {
  CODER_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeApprovalCard,
  makeAskCard,
  mountDraftBoard,
  openAgent,
  readComposerAfterCards,
  registerDraftBoardHooks,
  setViewport,
  type DraftBoard,
} from "./composer-draft-test-fixture.tsx";

/** 标准 1 点名的那种真实草稿：中文、全角标点、中英混排、不加空格的加粗。不含回车（回车会直接发出去）。 */
const REAL_DRAFT = "**结论。**后文接着测 API 接口，再看「全角标点」：逗号，顿号、问号？叹号！还有 PR 868 的 mixed 中英 text（括号）……";

const QID_APPROVAL = "q:draft868approve";
const QID_ASK = "q:draft868ask0001";

type User = ReturnType<typeof userEvent.setup>;

registerDraftBoardHooks();

async function typeDraftIntoCoder(user: User): Promise<void> {
  await openAgent(CODER_ID);
  const textarea = await findComposerTextarea();
  await user.type(textarea, REAL_DRAFT);
  expect(textarea.value).toBe(REAL_DRAFT);
}

async function pressApproval(user: User, board: DraftBoard, button: "allow-once" | "deny"): Promise<void> {
  const target = await screen.findByTestId(`question-${button}-${QID_APPROVAL}`);
  await user.click(target);
  await waitFor(() => { expect(board.server.answerCalls.map((c) => c.questionId)).toContain(QID_APPROVAL); });
  await waitFor(() => { expect(screen.queryByTestId(`approval-dock-${QID_APPROVAL}`)).toBeNull(); });
}

async function answerAsk(user: User, board: DraftBoard): Promise<void> {
  await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
  await user.click(screen.getByTestId(`ask-option-${QID_ASK}-0-0`));
  const submit = screen.getByTestId(`question-submit-ask-${QID_ASK}`);
  await waitFor(() => { expect(submit.hasAttribute("disabled")).toBe(false); });
  await user.click(submit);
  await waitFor(() => { expect(board.server.answerCalls.map((c) => c.questionId)).toContain(QID_ASK); });
}

describe.each(VIEWPORTS)("$name $width×$height", (viewport) => {
  beforeEach(() => { setViewport(viewport); });

  it("标准 3：审批卡片——打了真实草稿没发，AI 弹出 approval 审批卡，点「允许一次」卡片消失、AI 接着干活后，输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeApprovalCard(QID_APPROVAL));
    await pressApproval(user, board, "allow-once");
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 3：审批卡片——打了真实草稿没发，AI 弹出 approval 审批卡，点「拒绝」卡片消失后，输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeApprovalCard(QID_APPROVAL));
    await pressApproval(user, board, "deny");

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 4：连续切换卡片——先弹 approval（点「允许一次」）紧接着切到排在后面的 ask_user（答完提交），所有卡片消失后输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeApprovalCard(QID_APPROVAL, "2026-12-20T10:04:00.000Z"), makeAskCard(QID_ASK, false, "2026-12-20T10:05:00.000Z"));
    await pressApproval(user, board, "allow-once");
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    await advancePastDockCardSwapGuard();
    await answerAsk(user, board);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 4：连续切换卡片——先弹 ask_user，再插进来一张更早的 approval 把它顶掉（点「拒绝」），回到 ask_user 答完，所有卡片消失后输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_ASK, false, "2026-12-20T10:05:00.000Z"));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    board.popCards(makeApprovalCard(QID_APPROVAL, "2026-12-20T10:04:00.000Z"));
    await screen.findByTestId(`approval-dock-${QID_APPROVAL}`);
    await advancePastDockCardSwapGuard();
    await pressApproval(user, board, "deny");
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    await advancePastDockCardSwapGuard();
    await answerAsk(user, board);
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });

  it("标准 4：连续切换卡片——ask_user 答完、输入框还锁着时又弹 approval（点「允许一次」），所有卡片消失后输入框原来的字一字不差", async () => {
    const user = userEvent.setup();
    const board = mountDraftBoard();
    await typeDraftIntoCoder(user);

    board.popCards(makeAskCard(QID_ASK, true, "2026-12-20T10:05:00.000Z"));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    await user.click(screen.getByTestId(`ask-option-${QID_ASK}-0-1`));
    await user.click(screen.getByTestId(`question-submit-ask-${QID_ASK}`));
    await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
    board.popCards(makeApprovalCard(QID_APPROVAL, "2026-12-20T10:06:00.000Z"));
    await screen.findByTestId(`approval-dock-${QID_APPROVAL}`);
    await advancePastDockCardSwapGuard();
    await pressApproval(user, board, "allow-once");
    board.resumeAgent(CODER_ID);

    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);
  });
});
