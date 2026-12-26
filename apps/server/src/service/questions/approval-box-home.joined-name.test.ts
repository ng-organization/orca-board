import { expect, it } from "vitest";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const HOME = "/home/zed7";
const DEFAULT_COMMAND = "touch demo.txt && ls";
const DEFAULT_DESCRIPTION = "Create demo.txt and list directory contents";

function readBox(command: string, descriptionRows: readonly string[]) {
  const screen = claudeScreen("approval")
    .replace(`\n ${DEFAULT_COMMAND}\n`, () => `\n ${command}\n`)
    .replace(`\n ${DEFAULT_DESCRIPTION}\n`, () => `\n${descriptionRows.map((row) => ` ${row}`).join("\n")}\n`);
  return readApprovalBox(screen, {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd: `${HOME}/demo-repo`,
    homeDir: HOME,
  });
}

it("批准卡：拼成目录名的写法在说明段折行处断开时判只读", () => {
  const rowsFor = (tail: string, next: string) => [`${"a".repeat(117 - tail.length)}${tail}`, next];
  expect(readBox(DEFAULT_COMMAND, rowsFor(" /tmp/-home-ot", "her9-demo/x")).ok).toBe(true);
  expect(readBox(DEFAULT_COMMAND, rowsFor(" /tmp/-home-ze", "d7-demo/x"))).toEqual({
    ok: false,
    reason: "home-path",
  });
});
