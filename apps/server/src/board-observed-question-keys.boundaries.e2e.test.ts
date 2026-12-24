import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { HerdrDispatchDeniedError, openHerdrConnection } from "./adapters/herdr-connection.ts";
import { createNoopLogger } from "./adapters/logger.ts";
import {
  listQuestions,
  postAnswer,
  withObservedBoard,
  type FakeAiSpec,
  type ListedQuestion,
} from "./board-observed-question-keys-test-fixture.ts";
import { claudeAskScreen, claudePermissionScreen } from "./board-observed-question-keys-screens-test-fixture.ts";
import { registerSeg5Question, waitSeg5QuestionOnce } from "./board-seg5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #764 验收 4：原有边界不回归，都经真实后台接口与假 herdr-core 的调用记录核对。
// - 要登录的题对手动起的 AI 仍 answerableOnBoard: false，交答案被拒、不按任何键。
// - 用 `orca run` 起的 AI（有钩子）的批准题照旧经钩子送回答案，终端一个键都不按。
// - 交答案只认已配对看板设备的凭证：命令工具的交办人凭证、钩子凭证都被拒、不按键；同一题用看板凭证能答（对照）。
// - 普通只读的 herdr 连接仍拒绝 terminal.keys，请求根本到不了 herdr-core。

const OPTIONS = [{ label: "main（主干）" }, { label: "release-2026-12" }, { label: "先不合，开草稿 PR" }] as const;
const QUESTION = "这次修复要合到哪个分支？";

const ASK_AI: FakeAiSpec = {
  address: "t1", name: "claude-nightly-fix", pid: 76_431,
  status: { state: "blocked", kind: "question", app: "claude-code", msg: "Claude has a question" },
  conversation: [
    { type: "user", timestamp: "2026-12-18T08:00:01.000Z", message: { content: "nightly 构建挂了，修好后合到合适的分支。" } },
    {
      type: "assistant", timestamp: "2026-12-18T08:00:03.000Z",
      message: { content: [{ type: "tool_use", id: "toolu_764_ask", name: "AskUserQuestion", input: { questions: [{ question: QUESTION, header: "目标分支", multiSelect: false, options: OPTIONS }] } }] },
    },
  ],
  screen: claudeAskScreen({ intro: "合之前确认一下目标分支。", header: "目标分支", question: QUESTION, options: OPTIONS }),
};

const LOGIN_AI: FakeAiSpec = {
  address: "t3", name: "claude-login-expired", pid: 76_433,
  status: { state: "blocked", kind: "auth", app: "claude-code", msg: "Session expired" },
  conversation: null,
  screen: { kind: "text", text: "API Error: 401 · OAuth token has expired · Please run /login\n\n> /login" },
};

const HOOK_AI: FakeAiSpec = {
  address: "t4", name: "claude-orca-run", pid: 76_434,
  status: { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: pnpm run build" },
  statusMs: Date.parse("2026-12-18T08:10:03.000Z"),
  conversation: null,
  screen: claudePermissionScreen({ command: "pnpm run build", description: "构建整个工作区", offerAlways: true }),
};

function keyAndTextCalls(calls: readonly { readonly method: string }[], mark: number): readonly string[] {
  return calls.slice(mark).map((call) => call.method).filter((method) => method === "terminal.keys" || method === "terminal.send");
}

async function questionOf(server: RunningServer, agentId: string): Promise<ListedQuestion> {
  return vi.waitFor(async () => {
    const hit = (await listQuestions(server, server.ownerToken)).find((q) => q.agentId === agentId);
    if (hit === undefined) throw new Error(`no question listed for ${agentId}`);
    return hit;
  }, { timeout: 5_000, interval: 100 });
}

function hookTokenFor(server: RunningServer, agentId: string): string {
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300,
    { origin: "restricted_hook", boundAgentId: agentId },
  ).token;
}

it("#764 验收 4（原有钩子题、登录题、凭证与只读通道边界不回归）：手动起的 AI 等登录时仍 answerableOnBoard: false，用看板凭证交答案也被拒，且不发任何按键", async () => {
  await withObservedBoard([LOGIN_AI], "", async ({ server, core, boardToken }) => {
    const login = await questionOf(server, "m1:t3");
    expect(login, "登录题仍是只读的观察题").toMatchObject({ kind: "login", source: "observed", answerableOnBoard: false });
    const mark = core.calls().length;
    const reply = await postAnswer(server, boardToken, login.id, { kind: "approval", decision: "allow" });
    expect(reply.status, "登录题交答案被拒").toBeGreaterThanOrEqual(400);
    expect(keyAndTextCalls(core.calls(), mark), "没有按任何键，也没有往终端打字").toEqual([]);
  });
});

it("#764 验收 4（原有钩子题、登录题、凭证与只读通道边界不回归）：orca run 起的 AI 的批准题照旧经钩子送回「允许」，终端 0 次 terminal.keys", async () => {
  await withObservedBoard([HOOK_AI], "", async ({ server, core, boardToken }) => {
    const hookToken = hookTokenFor(server, "m1:t4");
    const questionId = await registerSeg5Question(server, hookToken, {
      source: "hook", kind: "approval",
      approval: { toolName: "Bash", summary: "构建整个工作区", command: "pnpm run build", inputPreview: null, suggestions: [] },
    });
    const listed = await questionOf(server, "m1:t4");
    expect(listed, "列出来的是钩子题，不是从终端画面认出的观察题").toMatchObject({ id: questionId, source: "hook", answerableOnBoard: true });
    const mark = core.calls().length;
    const hookWait = waitSeg5QuestionOnce(server, hookToken, questionId);
    const reply = await postAnswer(server, boardToken, questionId, { kind: "approval", decision: "allow" });
    expect(reply.status, "看板交答案成功").toBeLessThan(300);
    expect(await hookWait, "钩子拿到了「允许」").toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
    expect(keyAndTextCalls(core.calls(), mark), "钩子题不往终端按键、不打字").toEqual([]);
  });
});

it("#764 验收 4（原有钩子题、登录题、凭证与只读通道边界不回归）：手动起的 AI 的选项题，命令工具的交办人凭证、钩子凭证交答案都被拒且不按键；同一题用已配对看板凭证能答（对照）", async () => {
  await withObservedBoard([ASK_AI], "", async ({ server, core, boardToken }) => {
    const ask = await questionOf(server, "m1:t1");
    const answer = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: ["release-2026-12"] }] };
    const mark = core.calls().length;
    const cliReply = await postAnswer(server, server.ownerToken, ask.id, answer);
    expect(cliReply.status, "命令工具存在磁盘上的交办人凭证不能交答案（403）").toBe(403);
    const hookReply = await postAnswer(server, hookTokenFor(server, "m1:t1"), ask.id, answer);
    expect(hookReply.status, "AI 自己的钩子凭证不能交答案").toBeGreaterThanOrEqual(401);
    expect(hookReply.status, "AI 自己的钩子凭证不能交答案").toBeLessThan(404);
    expect(keyAndTextCalls(core.calls(), mark), "被拒的作答一个键都没按").toEqual([]);
    expect(core.outcome("t1"), "终端里没有选项被选中").toBeNull();

    const boardReply = await postAnswer(server, boardToken, ask.id, answer);
    expect(boardReply.status, "对照：已配对看板设备的凭证能答这道题").toBeLessThan(300);
    await vi.waitFor(() => { if (core.outcome("t1") === null) throw new Error("not taken yet"); }, { timeout: 5_000, interval: 50 });
    expect(core.outcome("t1"), "对照：终端选中的正是第 2 项").toEqual({ index: 1, label: "release-2026-12", freeText: false });
  });
});

it("#764 验收 4（原有钩子题、登录题、凭证与只读通道边界不回归）：普通只读 herdr 连接仍拒绝 terminal.keys，请求到不了 herdr-core", async () => {
  await withObservedBoard([ASK_AI], "", async ({ core }) => {
    const conn = openHerdrConnection({ bin: core.bin, label: "readonly-764", logger: createNoopLogger() });
    try {
      const mark = core.calls().length;
      await expect(conn.call("terminal.keys", { terminal: "t1", keys: ["enter"] }, z.unknown(), 2_000), "只读连接拒绝 terminal.keys")
        .rejects.toThrow(HerdrDispatchDeniedError);
      const screen = await conn.call("terminal.read", { terminal: "t1" }, z.object({ text: z.string() }), 2_000);
      expect(screen.text, "只读连接照常能读画面").toContain(QUESTION);
      expect(keyAndTextCalls(core.calls(), mark), "herdr-core 没收到任何按键").toEqual([]);
      expect(core.outcome("t1"), "终端里没有选项被选中").toBeNull();
    } finally {
      await conn.close();
    }
  });
});
