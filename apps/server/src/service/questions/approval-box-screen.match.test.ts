import { expect, it } from "vitest";
import { readApprovalBox, type ApprovalBoxReading } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const CWD = "/home/dev/demo-repo";
const COMMAND = "touch demo.txt && ls";

function read(screen: string, message: string): ApprovalBoxReading {
  return readApprovalBox(screen, {
    state: "blocked",
    kind: "permission",
    message,
    cwd: CWD,
    homeDir: "/home/dev",
  });
}

function swap(screen: string, from: string, to: string): string {
  if (!screen.includes(from)) {
    throw new Error(`画面里缺少待替换文本：${from}`);
  }
  return screen.replace(from, () => to);
}

it.each([
  { label: "状态消息后面还多一截", command: `${COMMAND} -a /tmp` },
  { label: "状态消息前面还多一截", command: `rm -rf ./demo-data; ${COMMAND}` },
  { label: "框里比状态消息多一截", command: "touch demo.txt" },
  { label: "只差大小写", command: "touch Demo.txt && ls" },
])("第 3 条：框里的命令不是整条全等（$label）判只读 mismatch", ({ command }) => {
  expect(read(claudeScreen("approval"), `approve Bash: ${COMMAND}`).ok).toBe(true);
  expect(read(claudeScreen("approval"), `approve Bash: ${command}`)).toEqual({ ok: false, reason: "mismatch" });
});

it("第 1、4 条：改文件框的种类跟状态消息里的工具对不上（同一路径）判只读 mismatch", () => {
  const screen = claudeScreen("approval-edit-single");
  expect(read(screen, `approve Update: ${CWD}/inventory.txt`).ok).toBe(true);
  expect(read(screen, `approve Write: ${CWD}/inventory.txt`)).toEqual({ ok: false, reason: "mismatch" });
});

it("第 2 条：确认句跟框的种类对不上判只读 unreadable", () => {
  const screen = swap(claudeScreen("approval"), " Do you want to proceed?", " Do you want to create demo.txt?");
  expect(read(screen, `approve Bash: ${COMMAND}`)).toEqual({ ok: false, reason: "unreadable" });
});

it("第 2 条：「Yes」不在第一项时，允许的号跟着它走，不落到「以后都允许」那一项", () => {
  const reordered = swap(
    swap(claudeScreen("approval"), " ❯ 1. Yes\n", " ❯ 1. Yes, and always allow this command\n"),
    "   2. Yes, and always allow access to\n      ~/demo-repo from this project\n",
    "   2. Yes\n",
  );
  const reading = read(reordered, `approve Bash: ${COMMAND}`);
  expect(reading.ok && { allow: reading.box.allowOption, deny: reading.box.denyOption }).toEqual({ allow: 2, deny: 4 });
});

it.each(["/home/other", "/root"])("第 5 条：说明行或提示行带 %s 判只读 home-path", (path) => {
  const described = swap(
    claudeScreen("approval"),
    "\n Create demo.txt and list directory contents\n",
    `\n Inspect ${path}/notes\n`,
  );
  expect(read(described, `approve Bash: ${COMMAND}`)).toEqual({ ok: false, reason: "home-path" });
  const warned = swap(
    claudeScreen("approval-warning"),
    " The files touch may change or delete aren't known until it runs",
    ` The files under ${path}/notes aren't known`,
  );
  expect(read(warned, 'approve Bash: touch "$(date +%F).log" && rm -rf ./demo-data')).toEqual({
    ok: false,
    reason: "home-path",
  });
});
