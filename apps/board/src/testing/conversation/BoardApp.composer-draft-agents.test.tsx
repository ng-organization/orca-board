// @vitest-environment happy-dom
// 验收测试：#868 标准 7。草稿只属于打字的那个 AI：在 A（claude-coder）的输入框打了字没发（弹出再消失答题卡、或直接切走），
// 切到 B（claude-helper）时 B 的输入框是空的；B 打了字再切回 A、再回 B，A、B 的字互不串。
// 手机 390×844（从左上角抽屉切 AI）、电脑 1280×800（从侧栏切 AI）都测。
import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CODER_ID,
  HELPER_ID,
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
const HELPER_DRAFT = "B 这边另起一句：helper 的草稿，别串到 coder。";
const QID_ASK = "q:draft868agents1";

registerDraftBoardHooks();

/** 打开某个 AI，在它的输入框里一个字一个字打进草稿（不发）；返回打之前输入框里原有的字。 */
async function typeDraftInto(agentId: string, text: string): Promise<string> {
  await openAgent(agentId);
  const textarea = await findComposerTextarea();
  const before = textarea.value;
  await userEvent.setup().type(textarea, text);
  return before;
}

describe.each(VIEWPORTS)("$name $width×$height", (viewport) => {
  beforeEach(() => { setViewport(viewport); });

  it("标准 7：不同 AI 之间草稿隔离——A 打了字、A 弹出答题卡还没答时切到 B，B 的输入框是空的；B 打字后切回 A、答题卡消失，A 里没有 B 的字，再回 B 也没有 A 的字", async () => {
    const board = mountDraftBoard();
    await typeDraftInto(CODER_ID, REAL_DRAFT);
    board.popCards(makeAskCard(QID_ASK, false));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);

    expect(await typeDraftInto(HELPER_ID, HELPER_DRAFT), "B must start empty").toBe("");

    await openAgent(CODER_ID);
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    board.dropCard(QID_ASK);
    board.resumeAgent(CODER_ID);
    expect(await readComposerAfterCards()).not.toContain(HELPER_DRAFT);
    await openAgent(HELPER_ID);
    expect((await findComposerTextarea()).value).not.toContain(REAL_DRAFT);
  });

  it("标准 7：不同 AI 之间草稿隔离——A 打了字直接切到 B，B 的输入框是空的；B 打字后切回 A，A 里没有 B 的字，再回 B 也没有 A 的字", async () => {
    mountDraftBoard();
    await typeDraftInto(CODER_ID, REAL_DRAFT);

    expect(await typeDraftInto(HELPER_ID, HELPER_DRAFT), "B must start empty").toBe("");
    await openAgent(CODER_ID);
    expect((await findComposerTextarea()).value).not.toContain(HELPER_DRAFT);
    await openAgent(HELPER_ID);

    expect((await findComposerTextarea()).value).not.toContain(REAL_DRAFT);
  });

  it("标准 7：不同 AI 之间草稿隔离——A 打了字、弹出答题卡又消失（A 的字回来了）后切到 B，B 的输入框是空的", async () => {
    const board = mountDraftBoard();
    await typeDraftInto(CODER_ID, REAL_DRAFT);
    board.popCards(makeAskCard(QID_ASK, true));
    await screen.findByTestId(`ask-user-dock-${QID_ASK}`);
    board.dropCard(QID_ASK);
    board.resumeAgent(CODER_ID);
    expect(await readComposerAfterCards(), "composer draft must survive the card").toBe(REAL_DRAFT);

    await openAgent(HELPER_ID);

    await waitFor(() => { expect(screen.queryByTestId("ask-user-dock")).toBeNull(); });
    expect((await findComposerTextarea()).value).toBe("");
  });
});
