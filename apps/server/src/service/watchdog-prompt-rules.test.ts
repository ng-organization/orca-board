import { expect, it } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import {
  AGY_EDIT_APPROVAL_QUOTA_DIFF, AGY_GREP_INDIVIDUAL_QUOTA, AGY_GREP_QUOTA_WORDS, AGY_GREP_QUOTA_WORDS_WORKING, AGY_PLAIN_QUOTA_TEXT, AGY_QUOTA_BOX, AGY_QUOTA_MENU,
  AGY_SWITCH_STOP_AFTER_BOX, AGY_TRUST, CLAUDE_EDIT_APPROVAL, CLAUDE_READ_QUOTA_SOURCE, CLAUDE_TEST_LOG_QUOTA, CLAUDE_TRUST,
  GENERIC_APPROVAL, SWITCH_STOP_MSG, agyRunApproval, claudeBashApproval,
} from "../testing/watchdog-screens-1168-test-fixture.ts";
import { CONFIRMABLE_TRUST_SCREENS, HOME_TRUST_SCREENS, TRUST_SCREEN_STATUS } from "../testing/watchdog-trust-screens-test-fixture.ts";
import { matchTerminalPrompt } from "./watchdog-prompt-rules.ts";

const match = (aiProgram: string, screen: string, status: HerdrStatus | null = null) =>
  matchTerminalPrompt({ aiProgram, status, screenLines: screen.split("\n") });
const kindOf = (aiProgram: string, screen: string, status: HerdrStatus | null = null): string | null =>
  match(aiProgram, screen, status)?.kind ?? null;
const errorStatus = (msg: string): HerdrStatus => ({ state: "error", app: "x", msg });

const NEW_NO = "No, exit";
const NEW_YES = "Yes, I trust this repository";

/** 新版 Claude Code 信任框；`rows` 是选项（从上到下），`cursor` 是光标停在第几个。 */
function newTrustBox(rows: readonly string[], cursor: number | null): string {
  return [
    "Trust this repository?", "", "/work/repo", "Opened from /work/repo/apps", "",
    "Files here can run code without asking. Learn more", "",
    ...rows.map((row, idx) => `${idx === cursor ? "❯" : " "} ${row}`), "", "enter to confirm · esc to cancel",
  ].join("\n");
}

it("#1168 新版信任框：同意选项在上或在下、光标停在 No 或 Yes，都给出同意选项和光标各自在哪一行", () => {
  const cases = [
    { rows: [NEW_NO, NEW_YES], cursor: 0, consent: 1 },
    { rows: [NEW_NO, NEW_YES], cursor: 1, consent: 1 },
    { rows: [NEW_YES, NEW_NO], cursor: 0, consent: 0 },
    { rows: [NEW_YES, NEW_NO], cursor: 1, consent: 0 },
  ];
  for (const { rows, cursor, consent } of cases) {
    const screen = newTrustBox(rows, cursor);
    const found = match("claude", screen);
    expect(found?.kind).toBe("trust_prompt");
    expect(found?.trustChoice).toMatchObject({ consentOptionIndex: consent, cursorOptionIndex: cursor });
    const line = found?.trustChoice?.options[consent]?.lineIndex ?? -1;
    expect(screen.split("\n")[line], "行号指回屏幕上的同意选项").toContain(NEW_YES);
  }
});

it("#1168 旧版信任框：Yes, proceed / Yes, I trust this folder 都认，带编号、次序对调也认", () => {
  expect(match("claude", CLAUDE_TRUST)?.trustChoice).toMatchObject({ consentOptionIndex: 0, cursorOptionIndex: 0 });
  expect(match("agy", AGY_TRUST)?.trustChoice).toMatchObject({ consentOptionIndex: 0, cursorOptionIndex: 0 });
  const swapped = ["Accessing workspace:", "/work/repo", "", "❯ 1. No, exit", "  2. Yes, I trust this folder", "", "Enter to confirm · Esc to cancel"].join("\n");
  expect(match("claude", swapped)?.trustChoice).toMatchObject({ consentOptionIndex: 1, cursorOptionIndex: 0 });
});

it("#1168 信任框认不出的部分给空，不按位置猜：没有光标、同意选项换了说法、范围更大的同意项", () => {
  expect(match("claude", newTrustBox([NEW_NO, NEW_YES], null))?.trustChoice).toMatchObject({ consentOptionIndex: 1, cursorOptionIndex: null });
  expect(match("claude", newTrustBox([NEW_NO, "Continue anyway"], 0))?.trustChoice).toMatchObject({ consentOptionIndex: null, cursorOptionIndex: 0 });
  const broader = newTrustBox([NEW_NO, "Yes, I trust this repository and my home folder"], 0);
  expect(match("claude", broader)).toMatchObject({ kind: "trust_prompt", trustChoice: { consentOptionIndex: null } });
});

it("#1168 信任框的问法认得出才算数：标题在框的第一行才行，别的问法或夹在框中间的都标成认不出", () => {
  expect(match("claude", newTrustBox([NEW_NO, NEW_YES], 0))?.trustChoice?.questionRecognized).toBe(true);
  expect(match("claude", CLAUDE_TRUST)?.trustChoice?.questionRecognized).toBe(true);
  expect(match("agy", AGY_TRUST)?.trustChoice?.questionRecognized).toBe(true);
  const unknownTitle = ["Accessing workspace:", "/work/repo", "", "❯ 1. No, exit", "  2. Yes, I trust this folder", "", "Enter to confirm · Esc to cancel"].join("\n");
  expect(match("claude", unknownTitle)?.trustChoice?.questionRecognized).toBe(false);
  const quotedInOtherBox = ["Execute this step?", "Do you trust the files in this folder?", "", "❯ 1. Yes, proceed", "  2. No, exit"].join("\n");
  expect(match("claude", quotedInOtherBox)?.trustChoice?.questionRecognized).toBe(false);
});

it("#1168 普通输出里只提到信任框字样不算", () => {
  const mentions = [
    `⏺ The dialog asks "Trust this repository?" and offers:\n  No, exit\n  ${NEW_YES}\n\n> `,
    `⏺ Bash(grep -rn "I trust this" src)\n  ⎿  src/a.ts:1: "${NEW_YES}",\n     src/a.ts:2: "${NEW_NO}",\n\n> `,
    `⏺ ${newTrustBox([NEW_NO, NEW_YES], 0)}\n✻ Thinking… (esc to interrupt · 41s)`,
  ];
  for (const screen of mentions) expect(kindOf("claude", screen), screen).toBeNull();
});

it("#1168 额度框：agy 新旧两版、claude 的等待选项都认；引号、grep、测试日志和普通报错不认", () => {
  expect(kindOf("agy", AGY_QUOTA_BOX)).toBe("quota_prompt");
  expect(kindOf("agy", AGY_QUOTA_MENU)).toBe("quota_prompt");
  const claudeMenu = "What do you want to do?\n\n❯ 1. Stop and wait for limit to reset\n  2. Upgrade your plan\n\nEnter to confirm · Esc to cancel";
  expect(kindOf("claude", claudeMenu)).toBe("quota_prompt");
  expect(kindOf("agy", AGY_GREP_QUOTA_WORDS)).toBeNull();
  expect(kindOf("agy", AGY_PLAIN_QUOTA_TEXT, { state: "working", app: "agy" })).toBeNull();
  expect(kindOf("claude", CLAUDE_READ_QUOTA_SOURCE)).toBeNull();
  expect(kindOf("claude", CLAUDE_TEST_LOG_QUOTA)).toBeNull();
});

it("#1168 纯文字额度报错只在 error 时算，error 时屏幕上带引号或行号的字样也不算", () => {
  const msg = "Quota limit reached for this model";
  expect(kindOf("agy", `x ${msg}`, errorStatus(msg))).toBe("quota_prompt");
  expect(kindOf("agy", `x ${msg}`, errorStatus("request failed"))).toBe("quota_prompt");
  expect(kindOf("agy", `x ${msg}`, { state: "done", app: "agy", msg })).toBeNull();
  expect(kindOf("agy", `src/a.ts:12: ${msg}\n"${msg}"`, errorStatus("API Error: 500"))).toBeNull();
});

it("#1168 换号停机不算额度：停机提示在屏幕上或只在状态里都排除", () => {
  expect(kindOf("agy", AGY_SWITCH_STOP_AFTER_BOX, { state: "done", app: "agy" })).toBeNull();
  expect(kindOf("agy", AGY_QUOTA_BOX, errorStatus(SWITCH_STOP_MSG))).toBeNull();
});

it("#1168 确认框优先：框里原样带着信任框、额度框也判确认框，其他程序走通用规则", () => {
  const trustRows = ["$ cat trust.txt", "Do you trust the files in this folder?", "❯ 1. Trust this directory", "  2. Don't trust, exit"];
  for (const [program, screen] of [
    ["claude", claudeBashApproval(`grep "${NEW_YES}" a.txt`)], ["claude", CLAUDE_EDIT_APPROVAL],
    ["agy", agyRunApproval(trustRows)], ["agy", AGY_EDIT_APPROVAL_QUOTA_DIFF], ["codex", GENERIC_APPROVAL],
  ] as const) expect(kindOf(program, screen), screen).toBe("approval_prompt");
  const permission: HerdrStatus = { state: "blocked", app: "claude-code", kind: "permission", msg: "Allow?" };
  expect(kindOf("claude", AGY_QUOTA_BOX, permission), "程序自己报要批准").toBe("approval_prompt");
  expect(kindOf("someone-new", AGY_QUOTA_BOX), "没有专属规则的程序用全部规则").toBe("quota_prompt");
});

it("#1168 带撇号的额度报错认得出，成对引号里的不算", () => {
  const apiError = errorStatus("API Error: 429");
  expect(kindOf("claude", "⏺ You've hit your 5-hour limit · resets 5pm\n> ", apiError)).toBe("quota_prompt");
  expect(kindOf("claude", "⏺ You’ve hit your limit\n> ", apiError)).toBe("quota_prompt");
  for (const quoted of [`expect(text).toBe('usage limit reached')`, "matches `usage limit reached` only", `  "You've hit your 5-hour limit",`]) {
    expect(kindOf("claude", quoted, apiError), quoted).toBeNull();
  }
});

it("#1168 框底下多一行状态栏、按键提示折成两行，都还认得出", () => {
  const box = (hints: readonly string[]) => ["Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently", "", ...hints].join("\n");
  expect(kindOf("claude", box(["Esc to cancel · Tab to add additional instructions", "  Update available! Run: claude update"]))).toBe("approval_prompt");
  expect(kindOf("claude", box([" Esc to cancel · Tab to add", " additional instructions"]))).toBe("approval_prompt");
  expect(kindOf("claude", box([" Enter to select · Tab to add notes ·", " Esc to cancel"]))).toBe("approval_prompt");
  expect(kindOf("claude", box([" Tab to add additional notes · ctrl+e to", " explain · Esc to cancel", "  claude 2.1 · main"]))).toBe("approval_prompt");
  expect(kindOf("agy", `${AGY_QUOTA_BOX}\n ~/work/repo (main)   context 38%`)).toBe("quota_prompt");
});

it("#1168 正文引用整个框、下面还有输入框或在继续输出时，多认一行也不会误判", () => {
  const quoted = newTrustBox([NEW_NO, NEW_YES], 0);
  for (const below of ["> ", "❯", "● Reading the next file", "✻ Thinking… (esc to interrupt · 41s)", "line one\nline two"]) {
    expect(kindOf("claude", `${quoted}\n${below}`), below).toBeNull();
  }
});

it("#1168 计划确认框没有 No 选项也认", () => {
  const plan = [
    "Claude has written up a plan and is ready to execute. Would you like to", "proceed?", "",
    "❯ 1. Yes, and auto-accept edits", "  2. Yes, and manually approve edits", "  3. Tell Claude what to change",
  ].join("\n");
  expect(kindOf("claude", plan)).toBe("approval_prompt");
});

it("#1168 终端报停下等人却没认出框：等登录、没写原因都兜底算确认框，在问问题的不算", () => {
  const blocked = (kind?: string): HerdrStatus => ({ state: "blocked", app: "claude-code", ...(kind !== undefined ? { kind } : {}) });
  expect(kindOf("claude", "Open the URL to sign in", blocked("auth"))).toBe("approval_prompt");
  expect(kindOf("claude", "something new", blocked())).toBe("approval_prompt");
  expect(kindOf("claude", "Which color?", blocked("question"))).toBeNull();
  expect(kindOf("agy", AGY_QUOTA_MENU, blocked()), "认得出的框照框算").toBe("quota_prompt");
});

const named = (screens: Readonly<Record<string, string>>) => Object.entries(screens).map(([name, screen]) => ({ name, screen }));

it.each(named(CONFIRMABLE_TRUST_SCREENS))("#1168 真信任框 $name：终端报 blocked + permission 也认成信任框，同意项是 Yes 那行、光标在 No", ({ screen }) => {
  const found = match("claude", screen, TRUST_SCREEN_STATUS);
  expect(found).toMatchObject({ kind: "trust_prompt", ruleId: "claude.trust_box", exactLayout: true, trustChoice: { questionRecognized: true } });
  const { options, consentOptionIndex, cursorOptionIndex } = found?.trustChoice ?? { options: [], consentOptionIndex: null, cursorOptionIndex: null };
  expect(options[consentOptionIndex ?? -1]?.label).toMatch(/^Yes, I trust this (?:folder|repository)$/u);
  expect(options[cursorOptionIndex ?? -1]?.label).toBe("No, exit");
});

it.each(named(HOME_TRUST_SCREENS))("#1168 真信任框 $name 说到主目录：认成信任框，问法标成认不出", ({ screen }) => {
  for (const status of [TRUST_SCREEN_STATUS, null]) {
    expect(match("claude", screen, status)).toMatchObject({ kind: "trust_prompt", trustChoice: { questionRecognized: false } });
  }
  const wrapped = screen.replace("your home folder", "your home\n folder");
  expect(match("claude", wrapped, TRUST_SCREEN_STATUS), "窄屏把 home folder 折成两行").toMatchObject({ kind: "trust_prompt", trustChoice: { questionRecognized: false } });
});

it("#1168 终端报的是别的批准，屏上恰好有信任框字样：照旧是确认框；报信任目录但屏上没有信任框的也是", () => {
  for (const msg of ["Allow Bash(cat trust.txt)", "Allow Bash(echo trust this folder)", "Allow Edit(a.ts)"]) {
    expect(kindOf("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { ...TRUST_SCREEN_STATUS, msg }), msg).toBe("approval_prompt");
  }
  expect(kindOf("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { state: "blocked", app: "claude-code", kind: "permission" }), "没写原因").toBe("approval_prompt");
  expect(kindOf("claude", "something new", TRUST_SCREEN_STATUS)).toBe("approval_prompt");
});

const directoriesOf = (screen: string, aiProgram = "claude") => {
  const choice = match(aiProgram, screen)?.trustChoice;
  return [choice?.shownDirectory, choice?.openedFromDirectory];
};
const LONG_DIRECTORY = "/work/demo-projects-01/very-long-directory-name-for-wrapping/another-long-directory-segment/demo-board-feature-first-trust-1";

it("#1168 信任框写的目录：直接起、仓库子目录、git 工作目录、窄屏折行都读出一整条", () => {
  const { cap1, cap3, nar60, wt, wtsub } = CONFIRMABLE_TRUST_SCREENS;
  const root = "/work/demo-projects-01";
  expect(directoriesOf(cap1)).toEqual([`${root}/plain/new-folder`, null]);
  expect(directoriesOf(cap3)).toEqual([`${root}/repo`, null]);
  expect(directoriesOf(wt)).toEqual([`${root}/main`, `${root}/wt-1`]);
  expect(directoriesOf(wtsub)).toEqual([`${root}/main`, `${root}/wt-1/apps`]);
  expect(directoriesOf(nar60)).toEqual([LONG_DIRECTORY, null]);
  expect(directoriesOf(HOME_TRUST_SCREENS.homeroot), "只给目录，不因此改处置").toEqual(["/work/tester-profile", null]);
});

it("#1168 信任框的目录读不准就给空，不猜：空格处折行、省略号、没读全、折行长度对不上、引用的框", () => {
  const { cap1, nar60, spc60, wt } = CONFIRMABLE_TRUST_SCREENS;
  const unread = [null, null];
  expect(directoriesOf(spc60), "空格处折行").toEqual(unread);
  for (const dots of ["…", "..."]) expect(directoriesOf(cap1.replace("plain/new-folder", `${dots}/new-folder`)), dots).toEqual(unread);
  const lines = nar60.split("\n");
  expect(directoriesOf(lines.slice(3).join("\n")), "标题没读到").toEqual(unread);
  expect(directoriesOf(lines.slice(5).join("\n")), "从折行中间读起").toEqual(unread);
  expect(directoriesOf(lines.slice(2).join("\n")), "没有横线，不知道屏幕多宽").toEqual(unread);
  expect(directoriesOf(nar60.replace("for-wrap\n", "for-wra\n")), "没顶到右边就折了").toEqual(unread);
  expect(directoriesOf(nar60.replace(" │ ping", " │  ping")), "续行前多一个空格").toEqual(unread);
  expect(directoriesOf(`${cap1.trimEnd()}\nThis is what it shows.`), "正文引用的框").toEqual(unread);
  const openedFromWrapped = wt.replace("/wt-1", "/wt\n │ -1");
  expect(directoriesOf(openedFromWrapped), "Opened from 在但读不准：两个都给空，免得当成没有这一行").toEqual(unread);
});

it("#1168 旧版问法和 agy 的信任框也给目录", () => {
  expect(directoriesOf(CLAUDE_TRUST)).toEqual(["/work/repo", null]);
  expect(directoriesOf(AGY_TRUST, "agy")).toEqual(["/work/repo", null]);
  const accessing = ["Accessing workspace:", "", "/work/repo", "", "Quick safety check: ok?", "", "❯ 1. Yes, I trust this folder", "  2. No, exit", "", "Enter to confirm · Esc to cancel"];
  expect(directoriesOf(accessing.join("\n"))).toEqual(["/work/repo", null]);
});

it.each([
  { status: { state: "working", msg: "Reading files" }, kind: "trust_prompt" },
  { status: { state: "done", msg: "All done" }, kind: "trust_prompt" },
  { status: { state: "blocked", kind: "question", msg: "Which?" }, kind: "trust_prompt" },
  { status: { state: "blocked", kind: "auth", msg: "Login" }, kind: "approval_prompt" },
] as const)("#1168 状态说的是别的事（$status.state $status.msg），屏底有信任框样子也不许自动确认", ({ status, kind }) => {
  const found = match("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { app: "claude-code", ...status });
  expect(found?.kind).toBe(kind);
  expect(found?.trustChoice?.questionRecognized ?? false).toBe(false);
});

it("#1168 状态没带 msg、或只有空格时，信任框照旧认", () => {
  for (const status of [{ state: "idle" }, { state: "working" }, { state: "working", msg: " " }] as const) {
    expect(match("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { app: "claude-code", ...status })?.trustChoice?.questionRecognized).toBe(true);
  }
});

/** 没抓到真画面：这两句照 Claude Code 2.1.356 程序里的文字写，放的位置是猜的。 */
const withNote = (note: string) => CONFIRMABLE_TRUST_SCREENS.cap1.replace(" Files here", `${note}\n Files here`);

it("#1168 信任框说是链接起的会话：只叫上级，折成两行也认；说会预先批准工具的那句不挡", () => {
  const recognized = (note: string) => match("claude", withNote(note), TRUST_SCREEN_STATUS)?.trustChoice?.questionRecognized;
  expect(recognized(" A link started this session, so an earlier Yes doesn't count.")).toBe(false);
  expect(recognized(" A link started this\n session, so an earlier Yes doesn't count.")).toBe(false);
  expect(recognized(" Yes lets it pre-approve tools, add folders and run header commands.")).toBe(true);
});

it("#1168 agy 搜额度字样：还在干活、干完停下、哪怕另外报了错，屏上引用的字都不当额度框", () => {
  for (const screen of [AGY_GREP_QUOTA_WORDS_WORKING, AGY_GREP_INDIVIDUAL_QUOTA]) {
    for (const status of [{ state: "working", app: "agy" }, { state: "done", app: "agy" }, errorStatus("API Error: 500")] as const) {
      expect(match("agy", screen, status), `${status.state}: ${screen}`).toBeNull();
    }
  }
});

it.each([
  { label: "没见过的 kind", status: { state: "blocked", kind: "something_new" }, kind: "approval_prompt" },
  { label: "登录", status: { state: "blocked", kind: "auth" }, kind: "approval_prompt" },
  { label: "问题", status: { state: "blocked", kind: "question" }, kind: "trust_prompt" },
  { label: "问题，说明却写着信任目录", status: { state: "blocked", kind: "question", msg: "trust this folder" }, kind: "trust_prompt" },
  { label: "不是 blocked 也写了 kind", status: { state: "working", kind: "tool" }, kind: "trust_prompt" },
  { label: "空闲也写了 kind", status: { state: "idle", kind: "question" }, kind: "trust_prompt" },
  { label: "报错，没写说明", status: { state: "error" }, kind: "trust_prompt" },
] as const)("#1497 终端报的是别的事（$label），屏底有信任框样子也不许自动确认", ({ status, kind }) => {
  const found = match("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { app: "claude-code", ...status });
  expect(found?.kind).toBe(kind);
  expect(found?.trustChoice?.questionRecognized ?? false).toBe(false);
});

it("#1497 kind 是空的、或报的就是信任目录：信任框照样认", () => {
  for (const status of [{ state: "idle", kind: null }, { state: "working", kind: null }, TRUST_SCREEN_STATUS] as const) {
    expect(match("claude", CONFIRMABLE_TRUST_SCREENS.cap1, { app: "claude-code", ...status })?.trustChoice?.questionRecognized).toBe(true);
  }
});
