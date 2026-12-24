import { expect, it } from "vitest";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const DEV_HOME = "/home/dev";
const REPO_CWD = `${DEV_HOME}/demo-repo`;
const BASE_CMD_ROW = "\n touch demo.txt && ls\n";
const APPROVAL_COLS = 120;

function bashApprovalTerminal(command: string): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message: `approve Bash: ${command}`,
    cwd: REPO_CWD,
    homeDir: DEV_HOME,
  };
}

function withBashRows(rows: readonly string[]): string {
  const base = claudeScreen("approval");
  if (!base.includes(BASE_CMD_ROW)) {
    throw new Error("approval 画面缺少默认命令行");
  }
  return base.replace(BASE_CMD_ROW, () => `\n${rows.join("\n")}\n`);
}

function requireClickableBox(screen: string, command: string): ApprovalBox {
  const reading = readApprovalBox(screen, bashApprovalTerminal(command));
  if (!reading.ok) {
    throw new Error(`预期命令框可点，实际只读：${reading.reason}`);
  }
  return reading.box;
}

function buildWrappedApprovalPair(
  tail: string,
  continuation: string,
  firstRowCols: number,
): { readonly screen: string; readonly command: string } {
  const prefix = ' │ cat "';
  const filler = "a".repeat(firstRowCols - prefix.length - tail.length);
  const screen = withBashRows([`${prefix}${filler}${tail}`, ` │ ${continuation}`]);
  const command = `cat "${filler}${tail}${continuation}`;
  return { screen, command };
}

it.each([
  { command: "cat /tmp/../home/other/a.txt" },
  { command: "cat sub/../../../root/a.txt" },
  { command: "cat /srv/./../Users/other/x" },
  { command: "cat a/b/./home/other/notes.txt" },
  { command: "cat ./dir/../root/config" },
  { command: "cat /tmp/../home/dev/a.txt" },
  { command: "cat /home/dev/../other/a.txt" },
])("第 5 条（改动）：路径中间含 . 或 .. 段并指向主目录或 root（$command）判只读 home-path", ({ command }) => {
  expect(readApprovalBox(claudeScreen("approval"), bashApprovalTerminal("touch demo.txt && ls")).ok).toBe(true);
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

it("第 5 条（改动）：cd /home/dev 换行 ls 的短多行命令照旧能点并换成 ~", () => {
  const screen = withBashRows([` cd ${DEV_HOME}`, " ls"]);
  const box = requireClickableBox(screen, `cd ${DEV_HOME}\nls`);
  expect(box.shown).toContain("\n cd ~\n ls\n");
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
    label: "断在用户名中间 /srv/./../Users/ot + her/x",
    safeTail: " /srv/./../share/ot",
    safeNext: 'her/x"',
    badTail: " /srv/./../Users/ot",
    badNext: 'her/x"',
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
])("第 5 条（改动）：路径中间含 . 或 .. 的主目录在折行处断开（$label）判只读 home-path", ({
  safeTail,
  safeNext,
  badTail,
  badNext,
  cols,
}) => {
  const safe = buildWrappedApprovalPair(safeTail, safeNext, cols);
  expect(readApprovalBox(safe.screen, bashApprovalTerminal(safe.command)).ok).toBe(true);

  const bad = buildWrappedApprovalPair(badTail, badNext, cols);
  expect(readApprovalBox(bad.screen, bashApprovalTerminal(bad.command))).toEqual({
    ok: false,
    reason: "home-path",
  });
});
