import { expect, it } from "vitest";
import { readApprovalBox, type ApprovalBoxReading } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const OWN_HOME = "/home/dev";

/** The recorded Bash box with its command replaced by `rows`; `command` is what the status message carries. */
function readCommand(rows: readonly string[], command: string): ApprovalBoxReading {
  const screen = claudeScreen("approval")
    .replace("~/demo-repo from this project", "/var/tmp/demo-repo from this project")
    .replace("\n touch demo.txt && ls\n", () => `\n${rows.map((row) => ` ${row}`).join("\n")}\n`);
  return readApprovalBox(screen, {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd: `${OWN_HOME}/demo-repo`,
    homeDir: OWN_HOME,
  });
}

it.each([
  { command: "ssh root@server 'rm -rf /home/dev/project'" },
  { command: "scp report.txt root@server:/home/dev/report.txt" },
  { command: "rsync -a dist/ deploy@server:/home/dev/app/" },
  { command: "docker exec web sh -c 'rm -rf /home/dev/cache'" },
  { command: "su - other -c 'cat /home/dev/notes.txt'" },
])("验收打回：换成 ~ 会指到别的机器或别的用户主目录（$command）时判只读", ({ command }) => {
  expect(readCommand([command], command)).toEqual({ ok: false, reason: "home-path" });
});

it("验收打回：经 ssh 喂进去的多行脚本里的主目录不换成 ~，判只读", () => {
  const rows = ["ssh root@server <<'EOF'", "rm -rf /home/dev/project", "EOF"];
  expect(readCommand(rows, rows.join(" "))).toEqual({ ok: false, reason: "home-path" });
});

it.each([
  { command: "ls /srv/backup\\ /home/dev/x" },
  { command: 'ls "/srv/backup /home/dev/x"' },
])("验收打回：别处路径中间的一段（$command）不是自己主目录，不换成 ~，判只读", ({ command }) => {
  expect(readCommand([command], command)).toEqual({ ok: false, reason: "home-path" });
});

it("防改过头：本机命令只是路径里带 ssh 字样，照样能点并换成 ~", () => {
  const command = "cat /home/dev/.ssh/config";
  const reading = readCommand([command], command);
  expect(reading.ok && reading.box.shown).toContain("cat ~/.ssh/config");
});
