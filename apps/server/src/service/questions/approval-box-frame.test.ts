import { expect, it } from "vitest";
import { readApprovalBox, type ApprovalTerminal } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const BASH_MSG = "approve Bash: touch demo.txt && ls";
const WARNING_MSG = 'approve Bash: touch "$(date +%F).log" && rm -rf ./demo-data';
const WARNING_ROW = " The files touch may change or delete aren't known until it runs\n";
const EDIT_MSG = `approve Update: ${CWD}/inventory.txt`;
const EDIT_DASH = "╌".repeat(200);
const BASH_DASH = "╌".repeat(120);
const BASH_FOOTER = " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel";

function term(message: string): ApprovalTerminal {
  return { state: "blocked", kind: "permission", message, cwd: CWD, homeDir: HOME };
}

function swapOnce(source: string, target: string, next: string): string {
  if (!source.includes(target)) {
    throw new Error(`画面夹具里缺少片段：${target}`);
  }
  return source.replace(target, () => next);
}

// 注：approval-box-frame.ts:101（isFileBodyValid 的 bodyLines.length === 0）
// 与 103–104 行的 some 判定等价（空数组始终返回 false），且已由
// approval-box-screen.refusals.test.ts 的空正文 overwrite/create 用例守着，这里不重复造用例。
it.each([
  {
    label: "102：改文件框正文含未缩进非空行",
    fixture: "approval-edit-single",
    msg: EDIT_MSG,
    mutate: (s: string) => swapOnce(s, " 2 +count: 7\n", " 2 +count: 7\nunindented\n"),
  },
  {
    label: "115：上虚线前缺少空行",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(
        s,
        `\n Create demo.txt and list directory contents\n\n${BASH_DASH}\n`,
        `\n Create demo.txt and list directory contents\n${BASH_DASH}\n`,
      ),
  },
  {
    label: "117-118：框外多一条短虚线",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(
        s,
        "\n Create demo.txt and list directory contents\n",
        `\n Create demo.txt and list directory contents\n ${"╌".repeat(10)}\n`,
      ),
  },
  {
    label: "117-118：框外出现滚动箭头行（不含 N more）",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(
        s,
        "\n Create demo.txt and list directory contents\n",
        "\n Create demo.txt and list directory contents\n ↓ scroll\n",
      ),
  },
  {
    label: "117-118：确认句上方的风险提示里多一条短虚线",
    fixture: "approval-warning",
    msg: WARNING_MSG,
    mutate: (s: string) => swapOnce(s, WARNING_ROW, `${WARNING_ROW} ${"╌".repeat(10)}\n`),
  },
  {
    label: "117-118：确认句上方的风险提示里出现滚动箭头行",
    fixture: "approval-warning",
    msg: WARNING_MSG,
    mutate: (s: string) => swapOnce(s, WARNING_ROW, `${WARNING_ROW} ↓ scroll\n`),
  },
  {
    label: "121：改文件框缺少路径副标题",
    fixture: "approval-edit-single",
    msg: EDIT_MSG,
    mutate: (s: string) => swapOnce(s, "\n Edit file\n inventory.txt\n", "\n Edit file\n"),
  },
  {
    label: "155a：下虚线紧挨确认句（中间缺空行）",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, `\n${BASH_DASH}\n\n Do you want to proceed?`, `\n${BASH_DASH}\n Do you want to proceed?`),
  },
  {
    label: "155b：下虚线后第一行不是空行",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, `\n${BASH_DASH}\n\n Do you want to proceed?`, `\n${BASH_DASH}\n Note\n Do you want to proceed?`),
  },
  {
    label: "188a：选项序号不递增（跳号）",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, "\n   4. No\n", "\n   4. No\n   6. Extra option\n"),
  },
  {
    label: "188b：选项标签带复选框记号",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, "\n   4. No\n", "\n   4. No\n   5. [ ] Remember\n"),
  },
  {
    label: "188c：选项序号列不对齐",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, "\n   4. No\n", "\n   4. No\n     5. Misaligned\n"),
  },
  {
    label: "194a：选项中间续行缩进不足",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(s, "      ~/demo-repo from this project\n", "      ~/demo-repo from this project\n   extra\n"),
  },
  {
    label: "194b：选项中间续行含光标符",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(s, "      ~/demo-repo from this project\n", "      ~/demo-repo from this project\n     ❯ extra\n"),
  },
  {
    label: "253a：完全没有页脚行",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, `\n${BASH_FOOTER}`, ""),
  },
  {
    label: "253b：页脚两行之间夹空行",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(s, `\n${BASH_FOOTER}`, "\n tab to amend\n\n esc to cancel"),
  },
  {
    label: "253c：页脚行未缩进",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, `\n${BASH_FOOTER}`, `\n${BASH_FOOTER.trimStart()}`),
  },
  {
    label: "257-258a：页脚缺少 esc to cancel",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) => swapOnce(s, `\n${BASH_FOOTER}`, "\n tab to amend"),
  },
  {
    label: "257-258b：页脚出现重复段",
    fixture: "approval",
    msg: BASH_MSG,
    mutate: (s: string) =>
      swapOnce(s, `\n${BASH_FOOTER}`, "\n tab to amend · tab to amend · esc to cancel"),
  },
])("框结构拒绝分支（$label）判只读 unreadable", ({ fixture, msg, mutate }) => {
  const base = claudeScreen(fixture);
  expect(readApprovalBox(base, term(msg)).ok).toBe(true);
  expect(readApprovalBox(mutate(base), term(msg))).toEqual({ ok: false, reason: "unreadable" });
});

it("102 附：新建框正文同样拒绝未缩进非空行", () => {
  const base = swapOnce(
    swapOnce(
      swapOnce(claudeScreen("approval-overwrite-eol"), "\n Overwrite file\n", "\n Create file\n"),
      " Do you want to overwrite crlf.txt?",
      " Do you want to create crlf.txt?",
    ),
    `${EDIT_DASH}\n${EDIT_DASH}`,
    `${EDIT_DASH}\n 1  uno\n${EDIT_DASH}`,
  );
  const writeTerm = term(`approve Write: ${CWD}/crlf.txt`);
  expect(readApprovalBox(base, writeTerm).ok).toBe(true);
  const bad = swapOnce(base, " 1  uno\n", "1  uno\n");
  expect(readApprovalBox(bad, writeTerm)).toEqual({ ok: false, reason: "unreadable" });
});
