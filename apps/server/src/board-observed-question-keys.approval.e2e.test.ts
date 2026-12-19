import type { Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoardInto,
  listQuestions,
  postAnswer,
  withObservedBoard,
  type FakeAiSpec,
  type FakeCore,
  type ListedQuestion,
  type ScreenSpec,
} from "./board-observed-question-keys-test-fixture.ts";
import { claudeIdlePromptScreen, claudePermissionScreen, reportKeyPresses } from "./board-observed-question-keys-screens-test-fixture.ts";
import { PHONE, isAnswerPost, launchBoardBrowser, openConversation, readLayout, withBoardPage } from "./board-observed-question-keys-page-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #764 验收 3：手动起的 Claude Code 要跑 `pnpm run build`，终端弹出批准框（Yes / 不再问 / No）。
// 场景 A：手机上手指轻触「批准」或「拒绝」，后台核对屏幕上的命令和「Yes」「No」两个选项本身后只按选项键，
// 假终端最终记下的决定跟点的一致，按的键里没有文字。
// 场景 B（专门挡 ADR 0017「考虑过的做法」里记过的按错：等批准时发的「no thanks」被当成同意、命令真的跑了）：
// 屏幕上的命令其实换成了 `rm -rf`、或已退回普通输入提示符、或直接往接口交自由文字/非选项的回答时，
// 后台 0 次 terminal.keys 并拒绝。最后对照：画面对得上时「批准」能按下去，选中的是「Yes」。

const COMMAND = "pnpm run build";
const DESCRIPTION = "构建整个工作区（含看板前端），确认类型检查和打包都通过";
const TRANSCRIPT = "● BUILD_764：先跑一遍完整构建，看看今天合进来的改动有没有把打包弄坏。";
const PROMPT_3 = claudePermissionScreen({ command: COMMAND, description: DESCRIPTION, offerAlways: true });
const PROMPT_2 = claudePermissionScreen({ command: COMMAND, description: DESCRIPTION, offerAlways: false });
const NO_LABEL = "No, and tell Claude what to do differently (esc)";

function bashAi(screen: ScreenSpec): FakeAiSpec {
  return {
    address: "t2", name: "claude-build-check", pid: 76_421,
    status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Claude needs your permission to use Bash" },
    conversation: [
      { type: "user", timestamp: "2026-12-18T08:10:01.000Z", message: { content: "跑一遍完整构建，看看今天合进来的改动有没有把打包弄坏。" } },
      { type: "assistant", timestamp: "2026-12-18T08:10:02.000Z", message: { content: [{ type: "text", text: "BUILD_764：先跑一遍完整构建。" }] } },
      {
        type: "assistant", timestamp: "2026-12-18T08:10:03.000Z",
        message: { content: [{ type: "tool_use", id: "toolu_764_bash", name: "Bash", input: { command: COMMAND, description: DESCRIPTION } }] },
      },
    ],
    screen,
  };
}

let buildRoot = "";
let boardDist = "";
let browser: Browser | null = null;

beforeAll(async () => {
  buildRoot = mkdtempSync(join(tmpdir(), "orca-board-observed-keys-764-approval-"));
  boardDist = await buildBoardInto(buildRoot);
  browser = await launchBoardBrowser();
});

afterAll(async () => {
  if (browser !== null) await browser.close();
  if (buildRoot !== "") rmSync(buildRoot, { recursive: true, force: true });
});

async function approvalOf(server: RunningServer): Promise<ListedQuestion> {
  return vi.waitFor(async () => {
    const hit = (await listQuestions(server, server.ownerToken)).find((q) => q.agentId === "m1:t2");
    if (hit === undefined) throw new Error("the hand-started AI's approval is not listed yet");
    return hit;
  }, { timeout: 5_000, interval: 100 });
}

async function takenOption(core: FakeCore): Promise<unknown> {
  return vi.waitFor(() => {
    const outcome = core.outcome("t2");
    if (outcome === null) throw new Error("the terminal took no option yet");
    return outcome;
  }, { timeout: 5_000, interval: 50 });
}

const TAP_CASES = [
  { label: "批准（三选项批准框）", screen: PROMPT_3, button: /^(允许这一次|批准|允许)$/u, expected: { index: 0, label: "Yes", freeText: false } },
  { label: "拒绝（两选项批准框）", screen: PROMPT_2, button: /^拒绝$/u, expected: { index: 1, label: NO_LABEL, freeText: false } },
] as const;

it.each(TAP_CASES)("#764 验收 3（手动起的 AI 批准题可点批准/拒绝，且专门测试挡住 ADR 0017 记过的按错场景）：场景 A，390×844 手指轻触「$label」，核对命令与选项后只按选项键，终端记下的决定与所点一致", async ({ screen, button, expected }) => {
  const ai = bashAi(screen);
  await withObservedBoard([ai], boardDist, async ({ server, core }) => {
    if (browser === null) throw new Error("the browser did not start");
    await withBoardPage(browser, server, "phone", async (page) => {
      const view = await openConversation(page, "phone", "m1:t2", ai.name);
      const question = await approvalOf(server);
      expect(question.kind, "后台从对话文件认出的是批准题").toBe("approval");
      const dock = view.getByTestId(`approval-dock-${question.id}`);
      await dock.getByText(COMMAND).first().waitFor({ state: "visible" });
      const target = dock.getByRole("button", { name: button });
      expect(await target.count(), "卡片上有能点的批准/拒绝按钮").toBeGreaterThan(0);
      const mark = core.calls().length;
      const answered = page.waitForResponse(isAnswerPost);
      await target.first().tap();
      expect((await answered).status(), "看板提交成功").toBeLessThan(300);

      expect(await takenOption(core), "终端里最终选中的决定与交办人点的一致").toEqual(expected);
      const report = await vi.waitFor(() => {
        const seen = reportKeyPresses(core.calls(), mark, ai);
        if (seen.readsAfterKeys === 0) throw new Error("the backend did not read the screen again after pressing");
        return seen;
      }, { timeout: 5_000, interval: 50 });
      expect(report.readsBeforeKeys, "按键前先读了终端画面核对命令和选项").toBeGreaterThan(0);
      expect(report.keyCalls.length, "按了键").toBeGreaterThan(0);
      expect(report.unsafeKeys, "只按了导航/选项键，没有文字、没有 Esc").toEqual([]);
      expect(report.readsAfterKeys, "按完又读了一次画面，确认批准框已经过去").toBeGreaterThan(0);
      expect(report.textSends, "没有往终端粘贴任何文字").toBe(0);
      expect(core.strayKeys("t2"), "选完没有多按的键").toEqual([]);
      const layout = await readLayout(view);
      expect(layout.scrollWidth, "390 宽下不横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.clientWidth, "页面按 390 宽排版").toBeLessThanOrEqual(PHONE.width);
    });
  });
});

const GUARD_CASES: readonly { readonly label: string; readonly screen: ScreenSpec; readonly answer: unknown }[] = [
  {
    label: "屏幕上的命令其实换成了 rm -rf",
    screen: claudePermissionScreen({ command: "rm -rf ~/project/orca-board", description: "清掉整个项目目录重新拉取", offerAlways: false }),
    answer: { kind: "approval", decision: "allow" },
  },
  { label: "终端已退回普通输入提示符", screen: claudeIdlePromptScreen(TRANSCRIPT), answer: { kind: "approval", decision: "allow" } },
  { label: "拒绝时附带自由文字「no thanks」", screen: PROMPT_3, answer: { kind: "approval", decision: "deny", message: "no thanks" } },
  { label: "批准时附带自由文字", screen: PROMPT_3, answer: { kind: "approval", decision: "allow", message: "可以，跑吧" } },
  {
    label: "用自由文字回答代替批准/拒绝",
    screen: PROMPT_3,
    answer: { kind: "ask_user", answers: [{ question: "Do you want to proceed?", selectedLabels: [], freeText: "no thanks" }] },
  },
];

it("#764 验收 3（手动起的 AI 批准题可点批准/拒绝，且专门测试挡住 ADR 0017 记过的按错场景）：场景 B，命令被换成 rm -rf、已退回普通提示符、或交自由文字/非选项回答时，后台 0 次按键并拒绝；对照：画面对得上时批准选中「Yes」", async () => {
  const ai = bashAi(PROMPT_3);
  await withObservedBoard([ai], "", async ({ server, core, boardToken }) => {
    const question = await approvalOf(server);
    for (const guard of GUARD_CASES) {
      core.setScreen("t2", guard.screen);
      const mark = core.calls().length;
      const reply = await postAnswer(server, boardToken, question.id, guard.answer);
      const report = reportKeyPresses(core.calls(), mark, ai);
      expect(reply.status, `${guard.label}：后台拒绝`).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(reply.body), `${guard.label}：拒绝理由不是原先「手动起的只能回终端答」`).not.toContain("observed_terminal_only");
      expect(report.keyCalls, `${guard.label}：0 次 terminal.keys`).toEqual([]);
      expect(report.textSends, `${guard.label}：没有往终端粘贴文字`).toBe(0);
      expect(core.outcome("t2"), `${guard.label}：终端里什么都没被选中，绝不误批`).toBeNull();
      expect(core.typedText("t2"), `${guard.label}：终端没收到文字`).toEqual([]);
    }
    core.setScreen("t2", PROMPT_3);
    const reply = await postAnswer(server, boardToken, question.id, { kind: "approval", decision: "allow" });
    expect(reply.status, "对照：画面对得上时批准成功").toBeLessThan(300);
    expect(await takenOption(core), "对照：终端选中的是「Yes」这一项，不是「不再问」").toEqual({ index: 0, label: "Yes", freeText: false });
  });
});
