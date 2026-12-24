import { expect, it } from "vitest";
import {
  readApprovalBox,
  type ApprovalBoxReading,
  type ApprovalBoxRefusal,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const BASH_MSG = "approve Bash: touch demo.txt && ls";
const EDIT_SINGLE_MSG = `approve Update: ${CWD}/inventory.txt`;
const EDIT_PANEL_MSG = `approve Update: ${CWD}/paint.txt`;
const WRITE_EOL_MSG = `approve Write: ${CWD}/crlf.txt`;
const DASH_200 = "╌".repeat(200);
const indexes = (count: number): readonly number[] => [...Array(count).keys()];

function term(message: string | null, extra: Partial<ApprovalTerminal> = {}): ApprovalTerminal {
  return { state: "blocked", kind: "permission", message, cwd: CWD, homeDir: HOME, ...extra };
}

function editScreen(source: string, from: string, to: string): string {
  if (!source.includes(from)) {
    throw new Error(`基准画面里缺少待替换文本：${from}`);
  }
  return source.replace(from, () => to);
}

function readBeforeAndAfter(
  goodScreen: string,
  goodTerminal: ApprovalTerminal,
  badScreen: string,
  badTerminal: ApprovalTerminal,
): { readonly before: boolean; readonly after: ApprovalBoxReading } {
  return {
    before: readApprovalBox(goodScreen, goodTerminal).ok,
    after: readApprovalBox(badScreen, badTerminal),
  };
}

function refused(reason: ApprovalBoxRefusal): { readonly before: true; readonly after: ApprovalBoxReading } {
  return { before: true, after: { ok: false, reason } };
}

it.each([
  { label: "msg 是 permission prompt", bad: term("permission prompt") },
  { label: "msg 为空", bad: term(null) },
  { label: "msg 是别的工具 Read", bad: term(`approve Read: ${CWD}/demo.txt`) },
  { label: "终端状态不是 blocked", bad: term(BASH_MSG, { state: "working" }) },
  { label: "kind 不是 permission", bad: term(BASH_MSG, { kind: "question" }) },
  { label: "kind 为 null", bad: term(BASH_MSG, { kind: null }) },
])("第 1 条：状态或状态消息不满足（$label）判只读 status", ({ bad }) => {
  const screen = claudeScreen("approval");
  expect(readBeforeAndAfter(screen, term(BASH_MSG), screen, bad)).toEqual(refused("status"));
});

it("第 2 条：画面滚出去了（实录 approval-scrolled 含 ↑ 57 more lines，或改动加滚动记号）判只读 unreadable", () => {
  const tallCmd = ["cat > tall.md <<'EOF'", ...indexes(160).map((i) => `line ${String(i + 1)} fine`), "EOF"].join(" ");
  expect(readApprovalBox(claudeScreen("approval-scrolled"), term(`approve Bash: ${tallCmd}`))).toEqual({
    ok: false,
    reason: "unreadable",
  });
  const base = claudeScreen("approval");
  const withMoreLines = editScreen(base, "\n   4. No\n", "\n   4. No\n ↑ 3 more lines\n");
  expect(readBeforeAndAfter(base, term(BASH_MSG), withMoreLines, term(BASH_MSG))).toEqual(refused("unreadable"));
});

it.each([
  {
    label: "超长单行中间出现 … [+120 chars]",
    mutate: (s: string) => editScreen(s, "\n touch demo.txt && ls\n", "\n touch demo… [+120 chars].txt && ls\n"),
    msg: "approve Bash: touch demo… [+120 chars].txt && ls",
  },
  {
    label: "页脚写着 not all shown",
    mutate: (s: string) => editScreen(s, "tab to amend · ", "tab to amend · content not all shown · "),
    msg: BASH_MSG,
  },
  {
    label: "框内折叠出现 … +40 lines",
    mutate: (s: string) => editScreen(s, "\n touch demo.txt && ls\n", "\n touch demo.txt\n … +40 lines\n ls\n"),
    msg: "approve Bash: touch demo.txt … +40 lines ls",
  },
])("第 2 条（改动）：命令框出现省略截断记号（$label）判只读 unreadable", ({ mutate, msg }) => {
  const base = claudeScreen("approval");
  expect(readBeforeAndAfter(base, term(BASH_MSG), mutate(base), term(msg))).toEqual(refused("unreadable"));
});

it.each([
  {
    label: "下虚线后写着 The diff doesn't show all…",
    mutate: (s: string) => editScreen(
      s,
      "\n Do you want to make this edit to inventory.txt?",
      "\n The diff doesn't show all occurrences of count in inventory.txt\n\n Do you want to make this edit to inventory.txt?",
    ),
  },
  {
    label: "页脚写着 places not shown",
    mutate: (s: string) => editScreen(s, "tab to amend · ", "tab to amend · 2 places not shown · "),
  },
  {
    label: "Edit file 两条虚线之间一行增删都没有",
    mutate: (s: string) => editScreen(s, " 2 -count: 4\n 2 +count: 7\n", " 2  count: 4\n"),
  },
])("第 2 条（改动）：改文件框没画全或无增删行（$label）判只读 unreadable", ({ mutate }) => {
  const base = claudeScreen("approval-edit-single");
  expect(readBeforeAndAfter(base, term(EDIT_SINGLE_MSG), mutate(base), term(EDIT_SINGLE_MSG))).toEqual(
    refused("unreadable"),
  );
});

it("第 2 条：覆盖旧文件只换行尾（实录 approval-overwrite-eol）及改动 Create file 虚线间无内容，判只读 unreadable", () => {
  const eolScreen = claudeScreen("approval-overwrite-eol");
  const withDiff = editScreen(eolScreen, `${DASH_200}\n${DASH_200}`, `${DASH_200}\n 1 -uno\n 1 +dos\n${DASH_200}`);
  expect(readBeforeAndAfter(withDiff, term(WRITE_EOL_MSG), eolScreen, term(WRITE_EOL_MSG))).toEqual(
    refused("unreadable"),
  );

  const emptyCreate = editScreen(
    editScreen(eolScreen, "\n Overwrite file\n", "\n Create file\n"),
    " Do you want to overwrite crlf.txt?",
    " Do you want to create crlf.txt?",
  );
  const filledCreate = editScreen(emptyCreate, `${DASH_200}\n${DASH_200}`, `${DASH_200}\n 1  uno\n 2  dos\n${DASH_200}`);
  expect(readBeforeAndAfter(filledCreate, term(WRITE_EOL_MSG), emptyCreate, term(WRITE_EOL_MSG))).toEqual(
    refused("unreadable"),
  );
});

it.each([
  {
    label: "虚线不成对（少了下虚线）",
    mutate: (s: string) => {
      const lines = s.split("\n");
      const last = lines.findLastIndex((line) => line.startsWith("╌"));
      return [...lines.slice(0, last), ...lines.slice(last + 1)].join("\n");
    },
  },
  {
    label: "标题是别的工具 Read file",
    mutate: (s: string) => editScreen(s, "\n Bash command\n", "\n Read file\n"),
  },
  {
    label: "确认句不认得",
    mutate: (s: string) => editScreen(s, " Do you want to proceed?", " Would you allow running this shell snippet?"),
  },
  {
    label: "选项里有两个 Yes",
    mutate: (s: string) => editScreen(
      s,
      "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
      "   3. Yes",
    ),
  },
  {
    label: "选项里没有 No",
    mutate: (s: string) => editScreen(s, "   4. No", "   4. Tell Claude what to do instead"),
  },
  {
    label: "选项里有两个光标",
    mutate: (s: string) => editScreen(s, "   4. No", " ❯ 4. No"),
  },
  {
    label: "选项里没有光标",
    mutate: (s: string) => editScreen(s, " ❯ 1. Yes", "   1. Yes"),
  },
  {
    label: "页脚多了认不得的一段",
    mutate: (s: string) => editScreen(s, "esc to cancel", "enter to save amended command · esc to cancel"),
  },
])("第 2 条（改动）：框结构不完整或画法不认得（$label）判只读 unreadable", ({ mutate }) => {
  const base = claudeScreen("approval");
  expect(readBeforeAndAfter(base, term(BASH_MSG), mutate(base), term(BASH_MSG))).toEqual(refused("unreadable"));
});

it.each([
  {
    label: "竖线不齐（中间有一行竖线偏了一列）",
    mutate: (s: string) => editScreen(s, "│paint.txt (untracked)", " │paint.txt (untracked)"),
  },
  {
    label: "改动栏表头第一行末尾不是 ✕",
    mutate: (s: string) => editScreen(s, "✕", " "),
  },
  {
    label: "改动栏表头第二行不是 N file(s) changed 开头",
    mutate: (s: string) => editScreen(s, "│1 file changed", "│changed: 1 file"),
  },
  {
    label: "框顶横线没铺满到竖线",
    mutate: (s: string) => editScreen(s, `${"─".repeat(110)}│`, `${"─".repeat(108)}  │`),
  },
])("第 2 条（改动）：右侧改动栏认不准（$label）判只读 unreadable", ({ mutate }) => {
  const base = claudeScreen("approval-edit-panel");
  expect(readBeforeAndAfter(base, term(EDIT_PANEL_MSG), mutate(base), term(EDIT_PANEL_MSG))).toEqual(
    refused("unreadable"),
  );
});

it("第 3 条（改动）：命令框里写成 <U+200B> 而 msg 里是原字符，判只读 mismatch", () => {
  const base = claudeScreen("approval");
  const escapedOnScreen = editScreen(base, "\n touch demo.txt && ls\n", "\n touch demo<U+200B>.txt && ls\n");
  expect(
    readBeforeAndAfter(base, term(BASH_MSG), escapedOnScreen, term("approve Bash: touch demo\u200b.txt && ls")),
  ).toEqual(refused("mismatch"));
});

it("第 3、4 条：命令跟 msg 不一样，或 Claude 进子目录导致改文件路径按 cwd 换整条后跟 msg 不一样，判只读 mismatch", () => {
  const bashBase = claudeScreen("approval");
  expect(
    readBeforeAndAfter(bashBase, term(BASH_MSG), bashBase, term("approve Bash: touch demo.txt && rm -rf ./demo-data")),
  ).toEqual(refused("mismatch"));

  const editBase = claudeScreen("approval-edit-single");
  expect(
    readBeforeAndAfter(editBase, term(EDIT_SINGLE_MSG), editBase, term(`approve Update: ${CWD}/subdir/inventory.txt`)),
  ).toEqual(refused("mismatch"));
});

it("第 4 条（改动）：Edit 或 Write 改文件框标题带 · from 判只读 subagent", () => {
  const editBase = claudeScreen("approval-edit-single");
  const subagentEdit = editScreen(editBase, "\n Edit file\n", "\n Edit file · from the worker agent\n");
  expect(readBeforeAndAfter(editBase, term(EDIT_SINGLE_MSG), subagentEdit, term(EDIT_SINGLE_MSG))).toEqual(
    refused("subagent"),
  );

  const writeBase = editScreen(
    claudeScreen("approval-overwrite-eol"),
    `${DASH_200}\n${DASH_200}`,
    `${DASH_200}\n 1 -uno\n 1 +dos\n${DASH_200}`,
  );
  const subagentWrite = editScreen(writeBase, "\n Overwrite file\n", "\n Overwrite file · from the worker agent\n");
  expect(readBeforeAndAfter(writeBase, term(WRITE_EOL_MSG), subagentWrite, term(WRITE_EOL_MSG))).toEqual(
    refused("subagent"),
  );
});

it("第 4 条：屏上同一路径有第二处没出结果的 Update(…) 行（实录 approval-edit 与改动）或有没跑完的命令（⎿  $ …），判只读 pending", () => {
  const twoUpdatesRecorded = claudeScreen("approval-edit");
  const singleUpdateFromRecorded = editScreen(twoUpdatesRecorded, "● Update(notes.txt)\n\n", "");
  const notesMsg = `approve Update: ${CWD}/notes.txt`;
  expect(readBeforeAndAfter(singleUpdateFromRecorded, term(notesMsg), twoUpdatesRecorded, term(notesMsg))).toEqual(
    refused("pending"),
  );

  const singleBase = claudeScreen("approval-edit-single");
  const duplicated = `● Update(inventory.txt)\n\n${singleBase}`;
  expect(readBeforeAndAfter(singleBase, term(EDIT_SINGLE_MSG), duplicated, term(EDIT_SINGLE_MSG))).toEqual(
    refused("pending"),
  );

  const runningBash = `● Bash(sleep 10)\n  ⎿  $ sleep 10\n\n${singleBase}`;
  expect(readBeforeAndAfter(singleBase, term(EDIT_SINGLE_MSG), runningBash, term(EDIT_SINGLE_MSG))).toEqual(
    refused("pending"),
  );
});

it("第 5 条（改动）：上卡内容超过 8000 字判只读 too-long", () => {
  const base = claudeScreen("approval-edit-single");
  const hugeDiff = indexes(120).map((i) => ` ${String(i + 10)} +row_${String(i)} = "${"x".repeat(65)}"`).join("\n");
  const oversized = editScreen(base, " 2 +count: 7", ` 2 +count: 7\n${hugeDiff}`);
  expect(readBeforeAndAfter(base, term(EDIT_SINGLE_MSG), oversized, term(EDIT_SINGLE_MSG))).toEqual(
    refused("too-long"),
  );
});

it.each([
  {
    label: "零宽连接符家庭表情 👨‍👩‍👧 后带框内 │",
    diffRow: ` 1 +colour = "👨‍👩‍👧 ${"a".repeat(89)}│rm"│`,
  },
  {
    label: "带肤色修饰手势 👍🏽 后带框内 │",
    diffRow: ` 1 +colour = "👍🏽 ${"a".repeat(91)}│"│`,
  },
])("第 2 条（改动）：带改动栏画面框内含组合表情（$label）宽度认不准判只读 unreadable", ({ diffRow }) => {
  const base = claudeScreen("approval-edit-panel");
  const mutated = editScreen(base, `\n 1 +colour = blue${" ".repeat(93)}│\n`, `\n${diffRow}\n`);
  expect(readBeforeAndAfter(base, term(EDIT_PANEL_MSG), mutated, term(EDIT_PANEL_MSG))).toEqual(
    refused("unreadable"),
  );
});

it("第 2 条（改动）：无改动栏时顶横线和两条虚线都只有 20 列、而屏上别的行更宽，判只读 unreadable", () => {
  const base = claudeScreen("approval");
  const narrowBox = editScreen(
    editScreen(base, `\n${"─".repeat(120)}\n`, `\n${"─".repeat(20)}\n`),
    `\n${"╌".repeat(120)}\n touch demo.txt && ls\n${"╌".repeat(120)}\n`,
    `\n${"╌".repeat(20)}\n touch demo.txt && ls\n${"╌".repeat(20)}\n`,
  );
  expect(readBeforeAndAfter(base, term(BASH_MSG), narrowBox, term(BASH_MSG))).toEqual(refused("unreadable"));
});
