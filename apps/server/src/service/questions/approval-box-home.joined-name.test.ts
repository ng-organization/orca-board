import { expect, it } from "vitest";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const HOME = "/home/zed7";
const DEFAULT_COMMAND = "touch demo.txt && ls";
const DEFAULT_DESCRIPTION = "Create demo.txt and list directory contents";

function readBox(command: string, descriptionRows: readonly string[], homeDir = HOME) {
  const screen = claudeScreen("approval")
    .replace(`\n ${DEFAULT_COMMAND}\n`, () => `\n ${command}\n`)
    .replace(`\n ${DEFAULT_DESCRIPTION}\n`, () => `\n${descriptionRows.map((row) => ` ${row}`).join("\n")}\n`);
  return readApprovalBox(screen, {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd: `${homeDir}/demo-repo`,
    homeDir,
  });
}

it.each([
  "cd /tmp/claude/-home-zed7; ls",
  "(cd /tmp/claude/-home-zed7)",
  "ls /tmp/claude/-home-zed7|cat",
  "ls /tmp/claude/{-home-zed7,b}",
  "ls -d /tmp/claude/-home-zed7*",
  "ls /tmp/claude/-home-zed7.jsonl",
])("批准卡：拼成目录名的写法后面接标点时判只读：%s", (command) => {
  expect(readBox("cd /tmp/claude/-home-other9; ls", [DEFAULT_DESCRIPTION]).ok).toBe(true);
  expect(readBox(command, [DEFAULT_DESCRIPTION])).toEqual({ ok: false, reason: "home-path" });
});

it("批准卡：拼成目录名的写法在说明段折行处断开时判只读", () => {
  const rowsFor = (tail: string, next: string) => [`${"a".repeat(117 - tail.length)}${tail}`, next];
  expect(readBox(DEFAULT_COMMAND, rowsFor(" /tmp/-home-ot", "her9-demo/x")).ok).toBe(true);
  expect(readBox(DEFAULT_COMMAND, rowsFor(" /tmp/-home-ze", "d7-demo/x"))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("批准卡：拼成目录名的写法大小写不同也判只读", () => {
  const macHome = "/Users/zed7";
  expect(readBox("ls /tmp/claude/-users-other9-demo", [DEFAULT_DESCRIPTION], macHome).ok).toBe(true);
  expect(readBox("ls /tmp/claude/-users-zed7-demo", [DEFAULT_DESCRIPTION], macHome)).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("批准卡：别人的主目录前面是 .../../ 时照旧判只读", () => {
  expect(readBox("cat .../../opt/other9/a", [DEFAULT_DESCRIPTION]).ok).toBe(true);
  expect(readBox("cat .../../home/other9/a", [DEFAULT_DESCRIPTION])).toEqual({ ok: false, reason: "home-path" });
});
