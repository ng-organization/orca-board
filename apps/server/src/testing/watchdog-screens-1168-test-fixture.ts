// #1168 验收夹具：各家 AI 程序停在提示框上时屏幕最底部的样子，以及只是普通输出里出现同样字样的反例。
// 额度框照 12-21 实际卡住的 agy 终端最后十几行（标题 Quota limit reached (…) / 选项行 ❯ Wait until quota resets /
// Switch model / Keyboard: ↑/↓ Navigate  enter Select  esc Close）与旧版菜单（Upgrade your plan + Switch model）；
// 反例照巡检试跑审查里实跑过的误杀现场（grep 输出、源码引号、命令确认框里带信任框 / 额度框原文）。
// 屏幕文字只用英文（后台源码不许有中文字面量），中文说明写在注释和测试文件里。

const WIDTH = 58;

/** 画一个圆角边框（agy / Claude Code 弹框的样子），每行左右各留一格。 */
function boxed(rows: readonly string[]): string[] {
  const edge = "─".repeat(WIDTH - 2);
  return [`╭${edge}╮`, ...rows.map((row) => `│ ${row.padEnd(WIDTH - 4)} │`), `╰${edge}╯`];
}

const screen = (...parts: readonly (string | readonly string[])[]): string => parts.flat().join("\n");

/** agy 空闲时最底部的输入框和状态栏。 */
const AGY_FOOTER = [...boxed([">"]), " ~/work/repo (feat/1168)   gemini-helium-high   context 38%"];
const AGY_THINKING = "✻ Thinking… (esc to interrupt · 41s)";
const AGY_KEYS = "Keyboard: ↑/↓ Navigate  enter Select  esc Close";

/** agy 新版额度框：标题行 + 单独成行的选项 + 键盘提示，整框在屏幕最底部。 */
export const AGY_QUOTA_BOX = screen(
  "● Edited apps/server/src/service/watchdog-engine.ts (+42 -3)",
  "● Ran (pnpm vitest run apps/server/src/service)",
  "  ⎿  Test Files  12 passed (12)",
  boxed(["Quota limit reached (gemini-4-neon-high, resets in 4h 12m)", "", "❯ Wait until quota resets", "  Switch model", "", AGY_KEYS]),
);

/** agy 旧版额度菜单：没有标题和键盘提示，但 Upgrade your plan 与 Switch model 各自单独成行。 */
export const AGY_QUOTA_MENU = screen(
  "● Ran (pnpm lint)",
  "  ⎿  0 problems",
  "You have reached your plan limit for this model.",
  "What would you like to do?",
  "❯ Wait until quota resets",
  "  Switch model",
  "  Upgrade your plan",
);

/** agy 输出里一条带引号的 grep 结果同时出现两个额度词（同一行 / 不同行各一次），不是弹框。 */
export const AGY_GREP_QUOTA_WORDS = screen(
  '● Ran (grep -rn "Wait until quota resets\\|Quota limit reached" src/)',
  '  ⎿  src/rules.ts:12:  "Wait until quota resets",',
  '     src/rules.ts:13:  "Quota limit reached",',
  "● Committed the rule table; stopping for review.",
  AGY_FOOTER,
);

/** 同上一屏，但 agy 还在 working（转圈）。 */
export const AGY_GREP_QUOTA_WORDS_WORKING = screen(
  '● Ran (grep -rn "Wait until quota resets\\|Quota limit reached" src/)',
  '  ⎿  src/rules.ts:12:  "Wait until quota resets",',
  AGY_THINKING,
);

/** agy 跑 grep 找 individual quota，干完停下等审。 */
export const AGY_GREP_INDIVIDUAL_QUOTA = screen(
  '● Ran (grep -n "individual quota" bin/trial.py)',
  '  ⎿  412:    if "individual quota" in text:',
  "● Fixed the matcher and committed; stopping for review.",
  AGY_FOOTER,
);

/** Claude Code 读源码：额度框的每个词都单独成一行，但都带引号、在源码里。 */
export const CLAUDE_READ_QUOTA_SOURCE = screen(
  "⏺ Read(apps/server/src/service/watchdog-rules.ts)",
  "  ⎿  export const AGY_QUOTA_WORDS = [",
  '       "Quota limit reached",',
  '       "Wait until quota resets",',
  '       "Switch model",',
  '       "Upgrade your plan",',
  "     ];",
  "",
  "> ",
);

/** Claude Code 跑测试的日志里有一行用例名带额度词（不是选项行）。 */
export const CLAUDE_TEST_LOG_QUOTA = screen(
  "⏺ Bash(pnpm vitest run watchdog)",
  "  ⎿   FAIL  watchdog.test.ts > Wait until quota resets option is detected",
  "      ✓ quota limit reached text only counts on error",
  "",
  "> ",
);

/** agy 在干活，普通输出里有一句纯文字额度报错（自动退避重试，不是弹框）。 */
export const AGY_PLAIN_QUOTA_TEXT = screen(
  "● Tool error: quota limit reached for gemini-4-neon-high, retrying with backoff",
  AGY_THINKING,
);

/** 额度框之后又出现换号停机提示（自动续跑因登录变了而停下）。 */
export const AGY_SWITCH_STOP_AFTER_BOX = screen(
  boxed(["Quota limit reached (gemini-4-neon-high)", "", "❯ Wait until quota resets", "  Switch model", "", AGY_KEYS]),
  "Automatic continue stopped · your login changed or ended",
);

export const SWITCH_STOP_MSG = "Automatic continue stopped · your login changed or ended";

/** Claude Code 首次进目录的信任框。 */
export const CLAUDE_TRUST = screen(
  boxed([
    "Do you trust the files in this folder?", "", "/work/repo", "",
    "Claude Code may read, write, or execute files contained in", "this directory. Only use files from trusted sources.", "",
    "❯ 1. Yes, proceed", "  2. No, exit",
  ]),
  "   Enter to confirm · Esc to exit",
);

/** agy 首次进目录的信任框。 */
export const AGY_TRUST = screen(
  boxed(["Do you trust the files in this folder?", "/work/repo", "", "❯ 1. Trust this directory", "  2. Don't trust, exit"]),
  " Enter to confirm · Esc to cancel",
);

const RULE = "─".repeat(WIDTH);

/** Claude Code 跑命令确认框（Bash 权限）。 */
export function claudeBashApproval(command: string): string {
  return screen(
    `⏺ Bash(${command})`, RULE, " Bash command", "", `   ${command}`, "   Run it in the repository", "",
    " Do you want to proceed?", " ❯ 1. Yes", `   2. Yes, and don't ask again for ${command} commands in /work/repo`,
    "   3. No, and tell Claude what to do differently (esc)", "", " Esc to cancel · Tab to add additional instructions",
  );
}

/** Claude Code 改文件确认框。 */
export const CLAUDE_EDIT_APPROVAL = screen(
  RULE, " Edit file", " apps/server/src/service/watchdog-engine.ts", "",
  "   41  -  const limit = 20;", "   41  +  const limit = limits.stallMinutes;", "",
  " Do you want to make this edit to watchdog-engine.ts?", " ❯ 1. Yes",
  "   2. Yes, allow all edits during this session (shift+tab)", "   3. No, and tell Claude what to do differently (esc)",
);

/** agy 跑命令确认框；`preview` 是框里原样显示的命令（可多行）。 */
export function agyRunApproval(preview: readonly string[]): string {
  return screen(boxed(["Run command", ...preview, "", "Do you want to proceed?", "❯ Allow once", "  Allow for this session", "  Deny"]), AGY_KEYS);
}

/** agy 改文件确认框，diff 里加的正好是一整段额度框文字。 */
export const AGY_EDIT_APPROVAL_QUOTA_DIFF = screen(boxed([
  "Edit file  apps/server/src/testing/screens.ts",
  "+ Quota limit reached (resets in 4h)", "+ ❯ Wait until quota resets", "+   Switch model", `+ ${AGY_KEYS}`,
  "", "Do you want to proceed?", "❯ Allow once", "  Deny",
]));

/** 其他 AI 程序（通用回退规则）的确认框。 */
export const GENERIC_APPROVAL = screen(
  "• Running cargo test --workspace", "", "Allow command?", "  $ cargo test --workspace", "",
  "Do you want to proceed?", "› Yes (y)", "  No (n)",
);

export const AGY_WORKING = screen("● Ran (pnpm typecheck)", "  ⎿  done in 41s", AGY_THINKING);
export const CLAUDE_API_ERROR = screen("⏺ Reading apps/server/src/index.ts", "  ⎿  API Error: 500 Internal server error", "> ");
export const AGY_CRASH = screen("● Ran (pnpm vitest run)", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", "[process exited with code 1]");
export const LIAISON_ERROR = screen("⏺ Checking the board", "  ⎿  API Error: 529 Overloaded", "> ");
