// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../pairing/shell/auth.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../testing/conversation/board-conversation-test-fixture.ts";
import { ReconnectableBoardStream, createFakeSeg5Fetch, type FakeSeg5ServerState } from "../testing/conversation/board-questions-test-fixture.ts";

// #1058 AC-4（提交失败写清具体步骤与错误编号，对齐 #1022）。看板上给手动起的 Claude 的单选题点选并提交，假后台让答题
// 接口失败，看卡片区域的问题反馈横幅：
// - 接口返回未预期的 INTERNAL_ERROR，且带 #1022 格式的错误编号（data.params.errorId = E-7K9M2Q、step、summary）时，
//   横幅不能退回无步骤、无编号的笼统旧文案「内部发生未预期错误。」，要写明是提交/回答这一步出错，并给出编号 E-7K9M2Q；
//   中英两份都要（决定第 84 条）。
// - 读屏核对、题目/选项/光标比对、发键、发完复读各步失败时，横幅写明卡在哪一步：发键前失败写明未发送任何按键，
//   发键后失败照实说按键（可能）已发出并引导去看终端画面。
// 假后台照真实后台的线上格式回错误体（{ defined, code, status, message, data }）。

const QUESTION_ID = "q:obs_m1_t1";
const QUESTION = "这次修复要合到哪个分支？";
const ERROR_ID = "E-7K9M2Q";
const OLD_GENERIC_ZH = "内部发生未预期错误。";
const OLD_GENERIC_EN = "An unexpected internal error occurred.";

function snapshot(): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: "2026-12-20T11:45:00.000Z", reason: "initial",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board",
      agents: [{
        id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        name: "claude-nightly-fix", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
        status: "waiting", waitingKind: "answer", statusSince: "2026-12-20T11:40:30.000Z", activity: "Claude has a question", turnSeq: 1,
      }],
    }],
  });
}

function manualClaudeAsk(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-20T11:45:00.000Z", totalCount: 1, groups: [],
    questions: [{
      id: QUESTION_ID, questionNumber: 10001, source: "observed", answerableOnBoard: true, kind: "ask_user",
      agentId: "m1:t1", agentName: "claude-nightly-fix", provider: "claude_code", machineCode: "m1", machineLabel: null,
      projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-20T11:40:30.000Z",
      askUser: {
        items: [{
          header: "目标分支", question: QUESTION, multiSelect: false, allowFreeText: false,
          options: [
            { label: "main（主干）", description: "直接合入主干，今晚随 nightly 发布" },
            { label: "release-2026-12", description: "发到 12 月发布分支，先给 QA 验证" },
            { label: "先不合，开草稿 PR", description: "只推分支、开草稿 PR，等你看过再说" },
          ],
        }],
      },
    }],
  }).questions.slice();
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

/** Opens the AI on the board, picks option 2 on its card, submits, and returns the banner's message (without the dismiss button). */
async function submitAndReadBanner(locale: "zh-CN" | "en", answerError: NonNullable<FakeSeg5ServerState["nextAnswerError"]>): Promise<string> {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = { questions: manualClaudeAsk(), listCalls: 0, answerCalls: [], nextAnswerError: answerError };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const boardStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeSeg5Fetch(state) })}
      eventStreamAdapter={boardStream.createAdapter()} conversationStreamAdapter={convAdapter} credentialStore={credentialStore}
      initialLocale={locale} now={() => Date.parse("2026-12-20T11:45:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.streams[0]?.push(snapshot());
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(sidebar).getByTestId("agent-open-m1:t1"));
  const dock = await screen.findByTestId(`ask-user-dock-${QUESTION_ID}`);
  await user.click(within(dock).getByText("release-2026-12"));
  await user.click(within(dock).getByTestId(`question-submit-ask-${QUESTION_ID}`));
  const banner = await waitFor(() => screen.getByTestId("questions-feedback-banner"));
  expect(state.answerCalls.map((call) => call.questionId), "看板确实发出了一次答题请求").toEqual([QUESTION_ID]);
  const dismiss = within(banner).queryByTestId("questions-feedback-dismiss")?.textContent ?? "";
  return banner.textContent.replace(dismiss, "").trim();
}

const INTERNAL_WITH_ERROR_ID = {
  status: 500, code: "INTERNAL_ERROR",
  data: { params: { errorId: ERROR_ID, step: "questions.answer", summary: "ps timed out" }, retryable: false, aiHint: "report_internal_error" },
};

it("#1058 AC-4（答题接口返回带 #1022 错误编号的 INTERNAL_ERROR 时，横幅写明提交回答这一步出错并给出编号）：中文看板横幅含 E-7K9M2Q、写明是提交/回答这一步，不再只是「内部发生未预期错误。」", async () => {
  const message = await submitAndReadBanner("zh-CN", INTERNAL_WITH_ERROR_ID);
  expect(message, "横幅给出了错误编号 E-7K9M2Q").toContain(ERROR_ID);
  expect(message, "横幅写明是提交/回答这一步出错").toMatch(/提交|回答|作答|答题/u);
  expect(message, "不再只是无步骤、无编号的笼统旧文案").not.toBe(OLD_GENERIC_ZH);
});

it("#1058 AC-4（答题接口返回带 #1022 错误编号的 INTERNAL_ERROR 时，横幅写明提交回答这一步出错并给出编号）：英文看板横幅同样含 E-7K9M2Q、写明是 submit/answer 这一步", async () => {
  const message = await submitAndReadBanner("en", INTERNAL_WITH_ERROR_ID);
  expect(message, "the banner shows error number E-7K9M2Q").toContain(ERROR_ID);
  expect(message, "the banner names the submit / answer step").toMatch(/submit|answer/iu);
  expect(message, "not just the old generic text").not.toBe(OLD_GENERIC_EN);
});

const MISMATCH = (reason: string) => ({
  status: 409, code: "OBSERVED_SCREEN_MISMATCH",
  data: { params: { questionId: QUESTION_ID, reason }, retryable: false, aiHint: "answer_in_terminal" },
});

const BEFORE_KEYS_CASES = [
  { step: "认题/读屏：终端上找不到这道题", reason: "prompt_not_on_screen" },
  { step: "读屏：读不到终端画面", reason: "screen_read_failed" },
  { step: "题目比对", reason: "question_mismatch" },
  { step: "选项比对", reason: "option_missing" },
  { step: "光标比对", reason: "cursor_not_found" },
] as const;

it.each(BEFORE_KEYS_CASES)("#1058 AC-4（各步失败时横幅写明卡在哪一步）：发键前「$step」（$reason）失败，横幅说明是终端画面这一步对不上并写明未发送任何按键", async ({ reason }) => {
  const message = await submitAndReadBanner("zh-CN", MISMATCH(reason));
  expect(message, "不是笼统的内部错误提示").not.toBe(OLD_GENERIC_ZH);
  expect(message, "说的是终端画面这一侧的哪一步").toMatch(/终端/u);
  expect(message, "发键前失败：写明未发送任何按键").toMatch(/未发送任何按键/u);
});

const AFTER_KEYS_CASES = [
  { step: "发键", reason: "post_key_send_failed" },
  { step: "发完复读：读不到画面", reason: "post_key_screen_read_failed" },
  { step: "发完复读：画面没变", reason: "screen_unchanged_after_keys" },
] as const;

it.each(AFTER_KEYS_CASES)("#1058 AC-4（各步失败时横幅写明卡在哪一步）：发键后「$step」（$reason）失败，横幅照实说按键已经（可能）发出并引导去看终端画面", async ({ reason }) => {
  const message = await submitAndReadBanner("zh-CN", MISMATCH(reason));
  expect(message, "不是笼统的内部错误提示").not.toBe(OLD_GENERIC_ZH);
  expect(message, "照实说按键已经（可能）发出").toMatch(/按键[^，。]{0,4}(?:已|可能)[^，。]{0,4}发出/u);
  expect(message, "引导去看终端画面").toMatch(/终端/u);
  expect(message, "不能说成没发键").not.toMatch(/未发送任何按键/u);
});
