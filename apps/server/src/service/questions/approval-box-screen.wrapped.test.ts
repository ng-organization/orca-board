import { expect, it } from "vitest";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const MARKER = "〈HOME〉";
const DEV_HOME = "/home/dev";
const REPO_DIR = `${DEV_HOME}/demo-repo`;
const INVENTORY_MSG = `approve Update: ${REPO_DIR}/inventory.txt`;
const FULL_EDIT_COLUMNS = 200;
const SHORT_WRAP_COLUMNS = FULL_EDIT_COLUMNS - 8;
const MULTILINE_DASH = "╌".repeat(FULL_EDIT_COLUMNS);

function wrapTerminal(message = INVENTORY_MSG): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message,
    cwd: REPO_DIR,
    homeDir: DEV_HOME,
  };
}

function replaceFragment(source: string, from: string, to: string): string {
  if (!source.includes(from)) {
    throw new Error(`画面里缺少待替换文本：${from}`);
  }
  return source.replace(from, () => to);
}

function buildWrappedEditScreen(firstRowTail: string, secondRow: string, firstRowCols: number): string {
  const base = claudeScreen("approval-edit-single");
  const head = ' 2 +note = "';
  const filler = "a".repeat(firstRowCols - head.length - firstRowTail.length);
  return replaceFragment(base, "\n 2 +count: 7\n", `\n${head}${filler}${firstRowTail}\n${secondRow}\n`);
}

function replaceMultilineBashBody(rows: readonly string[]): string {
  const base = claudeScreen("approval-multiline");
  const top = base.indexOf(MULTILINE_DASH);
  const bottom = base.lastIndexOf(MULTILINE_DASH);
  if (top < 0 || bottom <= top) {
    throw new Error("approval-multiline 虚线不完整");
  }
  return `${base.slice(0, top + MULTILINE_DASH.length)}\n${rows.join("\n")}\n${base.slice(bottom)}`;
}

function mustBeClickable(screen: string, terminal: ApprovalTerminal): ApprovalBox {
  const reading = readApprovalBox(screen, terminal);
  if (!reading.ok) {
    throw new Error(`预期短多行命令可点，实际返回只读：${reading.reason}`);
  }
  return reading.box;
}

it.each([
  { label: '续行带对齐空格与加号    +dev/a.txt"', nextRow: '   +dev/a.txt"' },
  { label: '续行带行号与加号  2 +dev/a.txt"', nextRow: ' 2 +dev/a.txt"' },
  { label: '续行纯空格缩进他人目录     other/a.txt"', nextRow: '    other/a.txt"' },
])("第 5 条（改动）：改文件框满宽首行以 /home/ 结尾且$label 时判只读 home-path", ({ nextRow }) => {
  const safeScreen = buildWrappedEditScreen(" /opt/", nextRow, FULL_EDIT_COLUMNS);
  expect(readApprovalBox(safeScreen, wrapTerminal()).ok).toBe(true);

  const brokenScreen = buildWrappedEditScreen(" /home/", nextRow, FULL_EDIT_COLUMNS);
  expect(readApprovalBox(brokenScreen, wrapTerminal())).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it('第 5 条（改动）：改文件框满宽首行以 /home/dev 结尾、续行是     ops/a.txt"（他人 /home/devops）判只读 home-path', () => {
  const safeScreen = buildWrappedEditScreen(" /opt/dev", '    ops/a.txt"', FULL_EDIT_COLUMNS);
  expect(readApprovalBox(safeScreen, wrapTerminal()).ok).toBe(true);

  const brokenScreen = buildWrappedEditScreen(" /home/dev", '    ops/a.txt"', FULL_EDIT_COLUMNS);
  expect(readApprovalBox(brokenScreen, wrapTerminal())).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  { label: '/home/ 接    +dev/a.txt"', safeTail: " /opt/", homeTail: " /home/", nextRow: '   +dev/a.txt"' },
  { label: '/home/ 接  2 +dev/a.txt"', safeTail: " /opt/", homeTail: " /home/", nextRow: ' 2 +dev/a.txt"' },
  { label: '/home/ 接     other/a.txt"', safeTail: " /opt/", homeTail: " /home/", nextRow: '    other/a.txt"' },
  { label: '/home/dev 接     ops/a.txt"', safeTail: " /opt/dev", homeTail: " /home/dev", nextRow: '    ops/a.txt"' },
])("第 5 条（改动）：改文件框首行比满宽短 8 列时主目录在折行处断开（$label）判只读 home-path", ({
  safeTail,
  homeTail,
  nextRow,
}) => {
  const safeScreen = buildWrappedEditScreen(safeTail, nextRow, SHORT_WRAP_COLUMNS);
  expect(readApprovalBox(safeScreen, wrapTerminal()).ok).toBe(true);

  const brokenScreen = buildWrappedEditScreen(homeTail, nextRow, SHORT_WRAP_COLUMNS);
  expect(readApprovalBox(brokenScreen, wrapTerminal())).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  {
    label: '首行尾 /home/dev 接纯空格续行     2  "（正文数字开头）',
    safeTail: " /opt/dev",
    homeTail: " /home/dev",
    nextRow: '    2  "',
  },
  {
    label: '首行尾 /home/dev 接纯空格续行     - x"（正文减号开头）',
    safeTail: " /opt/dev",
    homeTail: " /home/dev",
    nextRow: '    - x"',
  },
  {
    label: '首行尾 /home/ 接纯空格续行     42  "（正文数字开头）',
    safeTail: " /opt/",
    homeTail: " /home/",
    nextRow: '    42  "',
  },
  {
    label: '首行尾 /ho 接加号后带空格续行    + me/dev/a.txt"',
    safeTail: " /op",
    homeTail: " /ho",
    nextRow: '   + me/dev/a.txt"',
  },
  {
    label: '首行尾 /ho 接行号加号后带空格续行  2 + me/dev/a.txt"',
    safeTail: " /op",
    homeTail: " /ho",
    nextRow: ' 2 + me/dev/a.txt"',
  },
  {
    label: '首行尾 /ho 接单空格行号续行  2 me/dev/a.txt"',
    safeTail: " /op",
    homeTail: " /ho",
    nextRow: ' 2 me/dev/a.txt"',
  },
])("第 5 条（改动）：改文件框满宽折行边栏与纯空格续行边界（$label）判只读 home-path", ({
  safeTail,
  homeTail,
  nextRow,
}) => {
  const safeScreen = buildWrappedEditScreen(safeTail, nextRow, FULL_EDIT_COLUMNS);
  expect(readApprovalBox(safeScreen, wrapTerminal()).ok).toBe(true);

  const brokenScreen = buildWrappedEditScreen(homeTail, nextRow, FULL_EDIT_COLUMNS);
  expect(readApprovalBox(brokenScreen, wrapTerminal())).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 4 条（改动）：无改动栏时框上方同一文件有两处没出结果的折行 Update(…)，判只读 pending", () => {
  const singleBase = claudeScreen("approval-edit-single");
  const longDir = `${"sub-folder/".repeat(17)}pkg/`;
  const wrappedCall = `● Update(${longDir}\n  inventory.txt)`;
  const singleWrapped = replaceFragment(
    replaceFragment(singleBase, "● Update(inventory.txt)", wrappedCall),
    "\n Edit file\n inventory.txt\n",
    `\n Edit file\n ${longDir}inventor\n y.txt\n`,
  );
  const doubleWrapped = `${wrappedCall}\n\n${singleWrapped}`;
  const longMsg = `approve Update: ${REPO_DIR}/${longDir}inventory.txt`;
  expect(readApprovalBox(singleWrapped, wrapTerminal(longMsg)).ok).toBe(true);
  expect(readApprovalBox(doubleWrapped, wrapTerminal(longMsg))).toEqual({
    ok: false,
    reason: "pending",
  });
});

it.each([
  {
    label: "首行恰在 (dashboard) 右括号后折行",
    wrappedCall: `● Update(apps/web/src/app/${"sub-folder/".repeat(13)}(dashboard)\n  /page.tsx)`,
    boxSubtitle: ` apps/web/src/app/${"sub-folder/".repeat(13)}(dashboard)\n /page.tsx`,
    relPath: `apps/web/src/app/${"sub-folder/".repeat(13)}(dashboard)/page.tsx`,
  },
  {
    label: "次行续行恰在 (dashboard) 右括号后折到第三行",
    wrappedCall: `● Update(apps/web/src/app/${"sub-folder/".repeat(13)}\n  area/(dashboard)\n  /page.tsx)`,
    boxSubtitle: ` apps/web/src/app/${"sub-folder/".repeat(13)}area/(dashboard)\n /page.tsx`,
    relPath: `apps/web/src/app/${"sub-folder/".repeat(13)}area/(dashboard)/page.tsx`,
  },
])("第 4 条（改动）：框上方两处没出结果的 Update(…) 路径含 ) 且$label 时判只读 pending", ({
  wrappedCall,
  boxSubtitle,
  relPath,
}) => {
  const singleBase = claudeScreen("approval-edit-single");
  const singleWrapped = replaceFragment(
    replaceFragment(singleBase, "● Update(inventory.txt)", wrappedCall),
    "\n Edit file\n inventory.txt\n",
    `\n Edit file\n${boxSubtitle}\n`,
  );
  const doubleWrapped = `${wrappedCall}\n\n${singleWrapped}`;
  const targetMsg = `approve Update: ${REPO_DIR}/${relPath}`;
  expect(readApprovalBox(singleWrapped, wrapTerminal(targetMsg)).ok).toBe(true);
  expect(readApprovalBox(doubleWrapped, wrapTerminal(targetMsg))).toEqual({
    ok: false,
    reason: "pending",
  });
});

it("第 5 条（改动）：短的多行命令某行以 /home/dev 结尾且远不到屏宽（cd /home/dev 换行 ls），照样能点并把主目录换成记号", () => {
  const plainShort = replaceFragment(
    claudeScreen("approval"),
    "\n touch demo.txt && ls\n",
    `\n cd ${DEV_HOME}\n ls\n`,
  );
  const plainBox = mustBeClickable(plainShort, wrapTerminal(`approve Bash: cd ${DEV_HOME}\nls`));
  expect(plainBox.shown).toContain(`\n cd ${MARKER}\n ls\n`);
  expect(plainBox.shown).not.toContain(DEV_HOME);
  expect(plainBox.original).toContain(`\n cd ${DEV_HOME}\n ls\n`);

  const gutterShort = replaceMultilineBashBody([` │ cd ${DEV_HOME}`, " │ ls"]);
  const gutterBox = mustBeClickable(gutterShort, wrapTerminal(`approve Bash: cd ${DEV_HOME}\nls`));
  expect(gutterBox.shown).toContain(` │ cd ${MARKER}\n │ ls`);
  expect(gutterBox.shown).not.toContain(DEV_HOME);
  expect(gutterBox.original).toContain(` │ cd ${DEV_HOME}\n │ ls`);
});

it('第 5 条（改动）：改文件框满宽首行以 /var/cache/backup 结尾、纯空格续行以 /home/dev/index.html" 开头判只读 home-path', () => {
  const safeScreen = buildWrappedEditScreen(" /var/cache/backup", '    /opt/dev/index.html"', FULL_EDIT_COLUMNS);
  expect(readApprovalBox(safeScreen, wrapTerminal()).ok).toBe(true);

  const brokenScreen = buildWrappedEditScreen(" /var/cache/backup", `    ${DEV_HOME}/index.html"`, FULL_EDIT_COLUMNS);
  expect(readApprovalBox(brokenScreen, wrapTerminal())).toEqual({
    ok: false,
    reason: "home-path",
  });
});
