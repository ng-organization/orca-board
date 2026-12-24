import { expect, it } from "vitest";
import { readApprovalBox, type ApprovalTerminal } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const OWN_HOME = "/home/dev";

function terminal(command: string): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd: `${OWN_HOME}/demo-repo`,
    homeDir: OWN_HOME,
  };
}

function boxWith(target: string, rows: readonly string[]): string {
  return claudeScreen("approval").replace(target, () => `\n${rows.map((row) => ` ${row}`).join("\n")}\n`);
}

// Short rows never count as soft wraps, so each case below leaves exactly one of the later checks to refuse it.
it("竖条命令框里自己主目录断在两条短行之间，屏上的字和状态消息换过后对不上，不放行", () => {
  const screen = boxWith("\n touch demo.txt && ls\n", ["│ cat /ho", "│ me/dev/a.txt"]);
  expect(readApprovalBox(screen, terminal("cat /home/dev/a.txt")).ok).toBe(false);
});

it("说明行里自己主目录断在两条短行之间，判只读 home-path", () => {
  const screen = boxWith("\n Create demo.txt and list directory contents\n", ["Read /ho", "me/dev/demo-repo/a.txt"]);
  expect(readApprovalBox(screen, terminal("touch demo.txt && ls"))).toEqual({ ok: false, reason: "home-path" });
});
