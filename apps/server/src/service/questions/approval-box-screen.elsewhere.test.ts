import { expect, it } from "vitest";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalBoxReading,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const MARKER = "〈HOME〉";
const OWN_HOME = "/home/dev";
const WIN_HOME = "C:\\Users\\dev";
const DEFAULT_BASH_CMD = "touch demo.txt && ls";
const WARNING_CMD = 'touch "$(date +%F).log" && rm -rf ./demo-data';

function swapPiece(source: string, target: string, next: string): string {
  if (!source.includes(target)) {
    throw new Error(`基准画面里未找到片段：${target}`);
  }
  return source.replace(target, () => next);
}

function bashTerminal(command: string, homeDir = OWN_HOME): ApprovalTerminal {
  const cwd = homeDir === WIN_HOME ? `${WIN_HOME}\\demo-repo` : `${homeDir}/demo-repo`;
  return {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd,
    homeDir,
  };
}

function readCommand(
  rows: readonly string[],
  command: string,
  homeDir = OWN_HOME,
): ApprovalBoxReading {
  const noOptionTilde = swapPiece(
    claudeScreen("approval"),
    "~/demo-repo from this project",
    "/var/tmp/demo-repo from this project",
  );
  const screen = swapPiece(
    noOptionTilde,
    `\n ${DEFAULT_BASH_CMD}\n`,
    `\n${rows.map((row) => ` ${row}`).join("\n")}\n`,
  );
  return readApprovalBox(screen, bashTerminal(command, homeDir));
}

function mustReadCommand(
  rows: readonly string[],
  command: string,
  homeDir = OWN_HOME,
): ApprovalBox {
  const reading = readCommand(rows, command, homeDir);
  if (!reading.ok) {
    throw new Error(`预期命令框可点，实际只读：${reading.reason}`);
  }
  return reading.box;
}

it.each([
  { label: "ssh 远端命令", rows: ["ssh root@server 'rm -rf /home/dev/project'"], homeDir: OWN_HOME },
  { label: "scp 远端冒号路径", rows: ["scp report.txt root@server:/home/dev/report.txt"], homeDir: OWN_HOME },
  { label: "rsync 远端冒号路径", rows: ["rsync -a dist/ deploy@server:/home/dev/app/"], homeDir: OWN_HOME },
  { label: "docker exec 容器内命令", rows: ["docker exec web sh -c 'rm -rf /home/dev/cache'"], homeDir: OWN_HOME },
  { label: "su 切别的账号", rows: ["su - other -c 'cat /home/dev/notes.txt'"], homeDir: OWN_HOME },
  { label: "单引号包裹与紧贴右单引号", rows: ["cat '/home/dev/my notes.txt' && ls '/home/dev'"], homeDir: OWN_HOME },
  { label: "双引号包裹与紧贴右双引号", rows: ['cat "/home/dev/my notes.txt" && ls "/home/dev"'], homeDir: OWN_HOME },
  { label: "路径中间反斜杠转义空格", rows: ["ls /srv/backup\\ /home/dev/x"], homeDir: OWN_HOME },
  { label: "路径中间双引号空格", rows: ['ls "/srv/backup /home/dev/x"'], homeDir: OWN_HOME },
  { label: "路径中间直连子路径", rows: ["ls /srv/backup/home/dev/x"], homeDir: OWN_HOME },
  { label: "主目录后带 .. 段", rows: ["cat /home/dev/../x"], homeDir: OWN_HOME },
  { label: "前置 .. 段落回自己主目录", rows: ["cat /tmp/../home/dev/x"], homeDir: OWN_HOME },
  {
    label: "经 ssh 喂进去的 heredoc 多行脚本",
    rows: ["ssh root@server <<'EOF'", "rm -rf /home/dev/project", "EOF"],
    homeDir: OWN_HOME,
  },
  { label: "原文自带 ~ 与自己主目录并存", rows: ["cp /home/dev/a.txt ~/b.txt"], homeDir: OWN_HOME },
  { label: "紧跟分号 ;", rows: ["cd /home/dev; ls"], homeDir: OWN_HOME },
  { label: "紧跟管道 |", rows: ["ls /home/dev|wc -l"], homeDir: OWN_HOME },
  { label: "子 shell 紧跟右括号 )", rows: ["(cd /home/dev)"], homeDir: OWN_HOME },
  { label: "紧跟 && 与 >", rows: ["cd /home/dev&& ls -d /home/dev>/dev/null"], homeDir: OWN_HOME },
  { label: "紧跟 < 与 (", rows: ["cat /home/dev</dev/null && ls -d /home/dev(N)"], homeDir: OWN_HOME },
  { label: "自己主目录下小写 users 子目录", rows: ["cat /home/dev/users/a.txt"], homeDir: OWN_HOME },
  { label: "自己主目录下大写 Users 子目录", rows: ["cat /home/dev/Users/a.txt"], homeDir: OWN_HOME },
  { label: "自己主目录下 root 子目录", rows: ["ls /home/dev/root"], homeDir: OWN_HOME },
  { label: "路径带 .ssh 子目录", rows: ["cat /home/dev/.ssh/config"], homeDir: OWN_HOME },
  {
    label: "Windows 主目录 C:\\Users\\dev 后跟反斜杠与到头",
    rows: ["dir C:\\Users\\dev\\app && cd C:\\Users\\dev"],
    homeDir: WIN_HOME,
  },
])("命令段自己主目录换成记号（$label）：可点、逆替换还原原文、无主目录残留且不凭空冒出 ~", ({ rows, homeDir }) => {
  const box = mustReadCommand(rows, rows.join("\n"), homeDir);
  expect(box.shown).toContain(MARKER);
  expect(box.shown.replaceAll(MARKER, homeDir)).toBe(box.original);
  expect(box.shown.replace(/\s+/gu, "")).not.toContain(homeDir);
  expect(box.shown.includes("~")).toBe(box.original.includes("~"));
});

it.each([
  { command: "ls /home/dev2" },
  { command: "cat /home/dev-old/x" },
  { command: "cat /home/dev.bak/x" },
  { command: "cat /home/dev\\x" },
  { command: "export PATH=/home/dev:/usr/bin" },
  { command: "cat /Home/Dev/x" },
  { command: "cp /home/dev/a.txt /Home/Dev/b.txt" },
])("主目录后紧跟别的字或大小写不一致（$command）判只读 home-path", ({ command }) => {
  expect(readCommand([DEFAULT_BASH_CMD], DEFAULT_BASH_CMD).ok).toBe(true);
  expect(readCommand([command], command)).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  {
    label: "命令里只有记号",
    run: (token: string) => readCommand([`cat ${token}/notes.txt`], `cat ${token}/notes.txt`),
  },
  {
    label: "命令里记号加自己主目录",
    run: (token: string) =>
      readCommand([`cp ${OWN_HOME}/a.txt ${token}/b.txt`], `cp ${OWN_HOME}/a.txt ${token}/b.txt`),
  },
  {
    label: "说明行带记号",
    run: (token: string) =>
      readApprovalBox(
        swapPiece(
          claudeScreen("approval"),
          "\n Create demo.txt and list directory contents\n",
          `\n Inspect ${token}/demo-repo and list contents\n`,
        ),
        bashTerminal(DEFAULT_BASH_CMD),
      ),
  },
  {
    label: "提示行带记号",
    run: (token: string) =>
      readApprovalBox(
        swapPiece(
          claudeScreen("approval-warning"),
          " The files touch may change or delete aren't known until it runs",
          ` The files under ${token}/demo-repo aren't known`,
        ),
        bashTerminal(WARNING_CMD),
      ),
  },
  {
    label: "改文件框正文带记号",
    run: (token: string) =>
      readApprovalBox(
        swapPiece(claudeScreen("approval-edit-single"), " 2 +count: 7", ` 2 +dir: ${token}/demo-repo`),
        {
          state: "blocked",
          kind: "permission",
          message: `approve Update: ${OWN_HOME}/demo-repo/inventory.txt`,
          cwd: `${OWN_HOME}/demo-repo`,
          homeDir: OWN_HOME,
        },
      ),
  },
  {
    label: "状态消息单独带记号（改文件框屏上仅相对路径）",
    run: (token: string) =>
      readApprovalBox(claudeScreen("approval-edit-single"), {
        state: "blocked",
        kind: "permission",
        message: `approve Update: /var/tmp/${token}/inventory.txt`,
        cwd: `/var/tmp/${token}`,
        homeDir: OWN_HOME,
      }),
  },
])("原文带记号（$label）判只读 home-path，把记号换掉后能点", ({ run }) => {
  expect(run("plain-dir").ok).toBe(true);
  expect(run(MARKER)).toEqual({
    ok: false,
    reason: "home-path",
  });
});
