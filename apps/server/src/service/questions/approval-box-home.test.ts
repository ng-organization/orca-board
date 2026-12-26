import { expect, it } from "vitest";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const MARKER = "〈HOME〉";
const DEV_HOME = "/home/dev";
const REPO_CWD = `${DEV_HOME}/demo-repo`;
const DEFAULT_BASH_CMD = "touch demo.txt && ls";
const BASE_CMD_ROW = `\n ${DEFAULT_BASH_CMD}\n`;
const BASE_DESC_ROW = "\n Create demo.txt and list directory contents\n";
const APPROVAL_COLS = 120;

function bashApprovalTerminal(
  command: string,
  homeDir = DEV_HOME,
  cwd = REPO_CWD,
): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd,
    homeDir,
  };
}

function withBashRows(rows: readonly string[]): string {
  const base = claudeScreen("approval");
  if (!base.includes(BASE_CMD_ROW)) {
    throw new Error("approval 画面缺少默认命令行");
  }
  return base.replace(BASE_CMD_ROW, () => `\n${rows.join("\n")}\n`);
}

function withBashDescriptionRows(rows: readonly string[]): string {
  const base = claudeScreen("approval");
  if (!base.includes(BASE_DESC_ROW)) {
    throw new Error("approval 画面缺少默认说明行");
  }
  return base.replace(BASE_DESC_ROW, () => `\n${rows.join("\n")}\n`);
}

function requireClickableBox(
  screen: string,
  command: string,
  homeDir = DEV_HOME,
  cwd = REPO_CWD,
): ApprovalBox {
  const reading = readApprovalBox(screen, bashApprovalTerminal(command, homeDir, cwd));
  if (!reading.ok) {
    throw new Error(`预期命令框可点，实际只读：${reading.reason}`);
  }
  return reading.box;
}

function buildWrappedDescriptionScreen(
  tail: string,
  continuation: string,
  firstRowCols: number,
): string {
  const prefix = ' Read "';
  const filler = "a".repeat(firstRowCols - prefix.length - tail.length);
  return withBashDescriptionRows([`${prefix}${filler}${tail}`, ` ${continuation}`]);
}

it.each([
  { command: "cat /tmp/../home/other/a.txt" },
  { command: "cat sub/../../../root/a.txt" },
  { command: "cat /srv/./../Users/other/x" },
  { command: "cat a/b/./home/other/notes.txt" },
  { command: "cat ./dir/../root/config" },
])("第 5 条（改动）：路径中间含 . 或 .. 段并指向他人主目录或 root（$command）判只读 home-path", ({ command }) => {
  expect(readApprovalBox(claudeScreen("approval"), bashApprovalTerminal(DEFAULT_BASH_CMD)).ok).toBe(true);
  const mutated = withBashRows([` ${command}`]);
  expect(readApprovalBox(mutated, bashApprovalTerminal(command))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  { command: "cat /srv/home-assets/x" },
  { command: "cat src/home/x" },
  { command: "cat ./src/home/x" },
  { command: "cat /srv/Users/readme.md" },
])("第 5 条（改动）：路径中间无 . 或 .. 段的普通目录（$command）照旧能点", ({ command }) => {
  const screen = withBashRows([` ${command}`]);
  const box = requireClickableBox(screen, command);
  expect(box.shown).toContain(command);
  expect(box.shown).toBe(box.original);
});

it("第 5 条（改动）：cd /home/dev 换行 ls 的短多行命令照旧能点并换成记号", () => {
  const screen = withBashRows([` cd ${DEV_HOME}`, " ls"]);
  const box = requireClickableBox(screen, `cd ${DEV_HOME}\nls`);
  expect(box.shown).toContain(`\n cd ${MARKER}\n ls\n`);
  expect(box.shown).not.toContain(DEV_HOME);
});

it.each([
  {
    label: "断在 home 中间 /tmp/../ho + me/other/a.txt",
    safeTail: " /tmp/../va",
    safeNext: 'r/other/a.txt"',
    badTail: " /tmp/../ho",
    badNext: 'me/other/a.txt"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "断在 .. 与自己主目录之间 /tmp/.. + /home/dev/a.txt",
    safeTail: " /tmp/..",
    safeNext: '/var/dev/a.txt"',
    badTail: " /tmp/..",
    badNext: '/home/dev/a.txt"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "断在 .. 中间 sub/../../. + ./root/a.txt",
    safeTail: " sub/../../.",
    safeNext: './var/a.txt"',
    badTail: " sub/../../.",
    badNext: './root/a.txt"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "断在 root 中间 sub/../../../ro + ot/a.txt",
    safeTail: " sub/../../../va",
    safeNext: 'r/a.txt"',
    badTail: " sub/../../../ro",
    badNext: 'ot/a.txt"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "断在用户名中间 /srv/./../Users/ot + her/x",
    safeTail: " /srv/./../share/ot",
    safeNext: 'her/x"',
    badTail: " /srv/./../Users/ot",
    badNext: 'her/x"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "断在 Users 中间 /srv/./../Us + ers/other/x",
    safeTail: " /srv/./../sh",
    safeNext: 'are/other/x"',
    badTail: " /srv/./../Us",
    badNext: 'ers/other/x"',
    cols: APPROVAL_COLS - 2,
  },
  {
    label: "短 8 列提前折行断在前缀撞名处 /tmp/../home/dev + ops/a.txt",
    safeTail: " /tmp/../opt/dev",
    safeNext: 'ops/a.txt"',
    badTail: " /tmp/../home/dev",
    badNext: 'ops/a.txt"',
    cols: APPROVAL_COLS - 8,
  },
  {
    label: "短 8 列提前折行断在自己主目录与后缀之间 /home/dev + ops/a.txt",
    safeTail: " /opt/dev",
    safeNext: 'ops/a.txt"',
    badTail: " /home/dev",
    badNext: 'ops/a.txt"',
    cols: APPROVAL_COLS - 8,
  },
])("第 5 条（改动）：Bash 说明段主目录在折行处断开（$label）判只读 home-path", ({
  safeTail,
  safeNext,
  badTail,
  badNext,
  cols,
}) => {
  const safeScreen = buildWrappedDescriptionScreen(safeTail, safeNext, cols);
  expect(readApprovalBox(safeScreen, bashApprovalTerminal(DEFAULT_BASH_CMD)).ok).toBe(true);

  const badScreen = buildWrappedDescriptionScreen(badTail, badNext, cols);
  expect(readApprovalBox(badScreen, bashApprovalTerminal(DEFAULT_BASH_CMD))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  {
    label: "homeDir=/Users/alice 跑 cat /Users/alice\\ smith/a.txt",
    rows: [" cat /Users/alice\\ smith/a.txt"],
    command: "cat /Users/alice\\ smith/a.txt",
    homeDir: "/Users/alice",
    cwd: "/Users/alice/demo-repo",
  },
  {
    label: "cat /home/dev\\ops/a.txt",
    rows: [" cat /home/dev\\ops/a.txt"],
    command: "cat /home/dev\\ops/a.txt",
    homeDir: DEV_HOME,
    cwd: REPO_CWD,
  },
  {
    label: "cat /home/dev\\ 换行 ops/a.txt",
    rows: [" cat /home/dev\\", " ops/a.txt"],
    command: "cat /home/dev\\\nops/a.txt",
    homeDir: DEV_HOME,
    cwd: REPO_CWD,
  },
  {
    label: "cat ..\\..\\USERS\\other\\a.txt",
    rows: [" cat ..\\..\\USERS\\other\\a.txt"],
    command: "cat ..\\..\\USERS\\other\\a.txt",
    homeDir: DEV_HOME,
    cwd: REPO_CWD,
  },
])("第 5 条（改动）：POSIX 主目录后跟反斜杠或相对路径指向大写 USERS（$label）判只读 home-path", ({
  rows,
  command,
  homeDir,
  cwd,
}) => {
  expect(readApprovalBox(claudeScreen("approval"), bashApprovalTerminal(DEFAULT_BASH_CMD, homeDir, cwd)).ok).toBe(true);
  const mutated = withBashRows(rows);
  expect(readApprovalBox(mutated, bashApprovalTerminal(command, homeDir, cwd))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  { command: "cat /tmp/../home/dev/a.txt", expected: `cat /tmp/..${MARKER}/a.txt`, homeDir: DEV_HOME, cwd: REPO_CWD },
  { command: "cat /home/dev/../other/a.txt", expected: `cat ${MARKER}/../other/a.txt`, homeDir: DEV_HOME, cwd: REPO_CWD },
  { command: "cat /home/dev/./../other/a.txt", expected: `cat ${MARKER}/./../other/a.txt`, homeDir: DEV_HOME, cwd: REPO_CWD },
  { command: "cat /home/dev/demo-repo/../../other/a.txt", expected: `cat ${MARKER}/demo-repo/../../other/a.txt`, homeDir: DEV_HOME, cwd: REPO_CWD },
  { command: 'cat "/home/dev/a b/../../../other/x"', expected: `cat "${MARKER}/a b/../../../other/x"`, homeDir: DEV_HOME, cwd: REPO_CWD },
  {
    command: "cat C:\\Users\\dev\\..\\other\\a.txt",
    expected: `cat ${MARKER}\\..\\other\\a.txt`,
    homeDir: "C:\\Users\\dev",
    cwd: "C:\\Users\\dev\\demo-repo",
  },
])("第 5 条（改动）：命令段自己主目录带 .. 段（$command）能点并换成记号", ({ command, expected, homeDir, cwd }) => {
  const box = requireClickableBox(withBashRows([` ${command}`]), command, homeDir, cwd);
  expect(box.shown).toContain(expected);
  expect(box.shown).not.toContain(homeDir);
  expect(box.original).toContain(command);
});

it.each([
  {
    label: "cd /home/dev/demo-repo && cat ../notes.txt",
    command: "cd /home/dev/demo-repo && cat ../notes.txt",
    expectedShown: `cd ${MARKER}/demo-repo && cat ../notes.txt`,
  },
  {
    label: 'cat "/home/dev/My Docs/a.txt"',
    command: 'cat "/home/dev/My Docs/a.txt"',
    expectedShown: `cat "${MARKER}/My Docs/a.txt"`,
  },
])("第 5 条（改动）：防改过头——干净自己主目录路径（$label）照样能点并换成记号", ({ command, expectedShown }) => {
  const screen = withBashRows([` ${command}`]);
  const box = requireClickableBox(screen, command);
  expect(box.shown).toContain(expectedShown);
  expect(box.shown).not.toContain(DEV_HOME);
  expect(box.original).toContain(command);
});

it("第 5 条（改动）：Bash 框说明段单独带自己主目录（没有 ~）判只读 home-path", () => {
  const safeScreen = withBashDescriptionRows([" Read /var/tmp/demo-repo/notes.txt and list contents"]);
  expect(readApprovalBox(safeScreen, bashApprovalTerminal(DEFAULT_BASH_CMD)).ok).toBe(true);

  const ownHomeScreen = withBashDescriptionRows([` Read ${DEV_HOME}/demo-repo/notes.txt and list contents`]);
  expect(readApprovalBox(ownHomeScreen, bashApprovalTerminal(DEFAULT_BASH_CMD))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  { label: "C:\\Users\\dev2", command: "dir C:\\Users\\dev2\\app" },
  { label: "C:\\Users\\dev-old", command: "dir C:\\Users\\dev-old\\app" },
  { label: "C:\\Users\\dev.bak", command: "dir C:\\Users\\dev.bak\\app" },
])("第 5 条：Windows 他人主目录只是名字开头相同（$label）时不许替换，判只读 home-path", ({ command }) => {
  const winHome = "C:\\Users\\dev";
  const winCwd = `${winHome}\\demo-repo`;
  const safeScreen = withBashRows([` dir ${winHome}\\app`]);
  expect(readApprovalBox(safeScreen, bashApprovalTerminal(`dir ${winHome}\\app`, winHome, winCwd)).ok).toBe(true);

  const otherScreen = withBashRows([` ${command}`]);
  expect(readApprovalBox(otherScreen, bashApprovalTerminal(command, winHome, winCwd))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条：改文件框副标题很短又折行、里面带经 .. 绕回自己目录的他人主目录时判只读 home-path", () => {
  const base = claudeScreen("approval-edit-single");
  const replaceOnce = (source: string, from: string, to: string): string => {
    if (!source.includes(from)) {
      throw new Error(`approval-edit-single 画面缺少片段：${from}`);
    }
    return source.replace(from, () => to);
  };
  const makeEdit = (callArg: string, subtitleRows: readonly string[], targetPath: string): {
    readonly screen: string;
    readonly terminal: ApprovalTerminal;
  } => ({
    screen: replaceOnce(
      replaceOnce(base, "● Update(inventory.txt)", `● Update(${callArg})`),
      "\n Edit file\n inventory.txt\n",
      `\n Edit file\n${subtitleRows.map((row) => ` ${row}`).join("\n")}\n`,
    ),
    terminal: {
      state: "blocked",
      kind: "permission",
      message: `approve Update: ${targetPath}`,
      cwd: REPO_CWD,
      homeDir: DEV_HOME,
    },
  });

  const clean = makeEdit("/var/tmp/work/inventory.txt", ["/var/tmp/wo", "rk/inventory.txt"], "/var/tmp/work/inventory.txt");
  expect(readApprovalBox(clean.screen, clean.terminal).ok).toBe(true);

  const bad = makeEdit(
    "/home/other/../dev/demo-repo/inventory.txt",
    ["/ho", "me/other/../dev/demo-repo/inventory.txt"],
    `${REPO_CWD}/inventory.txt`,
  );
  expect(readApprovalBox(bad.screen, bad.terminal)).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  {
    label: "Linux /tmp/claude",
    command: "ls /tmp/claude/-home-zed7-project-demo/tasks",
    homeDir: "/home/zed7",
    cwd: "/home/zed7/demo-repo",
  },
  {
    label: "Linux ~/.claude/projects",
    command: "cat ~/.claude/projects/-home-zed7-demo/a.jsonl",
    homeDir: "/home/zed7",
    cwd: "/home/zed7/demo-repo",
  },
  {
    label: "macOS /tmp/claude",
    command: "ls /tmp/claude/-Users-zed7-project-demo/tasks",
    homeDir: "/Users/zed7",
    cwd: "/Users/zed7/demo-repo",
  },
  {
    label: "macOS ~/.claude/projects",
    command: "cat ~/.claude/projects/-Users-zed7-demo/a.jsonl",
    homeDir: "/Users/zed7",
    cwd: "/Users/zed7/demo-repo",
  },
])("#1825-3 批准卡：拼进目录名里的自己主目录账号名（$label）不许露账号名", ({
  command,
  homeDir,
  cwd,
}) => {
  const screen = withBashRows([` ${command}`]);
  const reading = readApprovalBox(screen, bashApprovalTerminal(command, homeDir, cwd));
  const outcome = reading.ok
    ? {
        ok: true as const,
        leaksAccount: reading.box.shown.includes("zed7"),
        keepsOriginal: reading.box.original.includes(command),
      }
    : { ok: false as const, reason: reading.reason };
  const expected = reading.ok
    ? { ok: true as const, leaksAccount: false, keepsOriginal: true }
    : { ok: false as const, reason: "home-path" };
  expect(outcome).toEqual(expected);
});

it.each([
  {
    label: "-home-page",
    command: "ls -home-page",
    homeDir: "/home/zed7",
    cwd: "/home/zed7/demo-repo",
  },
  {
    label: "my-home-zed7-tools",
    command: "ls my-home-zed7-tools",
    homeDir: "/home/zed7",
    cwd: "/home/zed7/demo-repo",
  },
  {
    label: "Linux 他人账号",
    command: "ls /tmp/claude/-home-other9-project-demo/tasks",
    homeDir: "/home/zed7",
    cwd: "/home/zed7/demo-repo",
  },
  {
    label: "macOS 他人账号",
    command: "cat ~/.claude/projects/-Users-other9-demo/a.jsonl",
    homeDir: "/Users/zed7",
    cwd: "/Users/zed7/demo-repo",
  },
])("#1825-3 批准卡守卫：普通词和他人账号拼成的串（$label）照旧可点且原样保留", ({
  command,
  homeDir,
  cwd,
}) => {
  const screen = withBashRows([` ${command}`]);
  const box = requireClickableBox(screen, command, homeDir, cwd);
  expect(box.shown).toContain(command);
  expect(box.shown).toBe(box.original);
});
