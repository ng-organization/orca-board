import { expect, it } from "vitest";
import {
  isSameApprovalBox,
  readApprovalBox,
  type ApprovalBox,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const MARKER = "〈HOME〉";
const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const DASH_200 = "╌".repeat(200);

function terminalWith(message: string, overrides: Partial<ApprovalTerminal> = {}): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message,
    cwd: CWD,
    homeDir: HOME,
    ...overrides,
  };
}

function replaceOnce(text: string, target: string, replacement: string): string {
  if (!text.includes(target)) {
    throw new Error(`画面夹具里找不到目标片段：${target}`);
  }
  return text.replace(target, () => replacement);
}

function expectClickable(screen: string, terminal: ApprovalTerminal): ApprovalBox {
  const reading = readApprovalBox(screen, terminal);
  if (!reading.ok) {
    throw new Error(`预期批准框可点，实际返回只读：${reading.reason}`);
  }
  return reading.box;
}

const repeatIndexes = (count: number): readonly number[] => [...Array(count).keys()];
const WRAPPED_COMMAND = `touch two.txt && echo ${repeatIndexes(20).map((i) => `pebble${String(i + 1)}-inside-the-jar`).join(" ")}`;
const MULTILINE_COMMAND = [
  "cat > sample.md <<'EOF'",
  `wide row: ${repeatIndexes(30).map((i) => `tile${String(i + 1)}-of-the-quilt`).join(" ")}`,
  `https://files.example.org/${repeatIndexes(30).map((i) => `part${String(i + 1)}-`).join("")}`,
  "蓝色积木按大小排好再放回木盒里".repeat(9),
  "| second column",
  "╌╌╌╌╌╌╌╌",
  "",
  "    nested row",
  "EOF",
].join("\n");

it.each([
  {
    label: "单行命令 approval",
    screenName: "approval",
    command: "touch demo.txt && ls",
    mustContain: ["Bash command", "Create demo.txt and list directory contents", "touch demo.txt && ls", "Do you want to proceed?"],
  },
  {
    label: "单行折成多行 approval-wrapped",
    screenName: "approval-wrapped",
    command: WRAPPED_COMMAND,
    mustContain: ["Bash command", "pebble1-inside-the-jar", "pebble20-inside-the-jar", "Do you want to proceed?"],
  },
  {
    label: "多行带空行缩进虚线竖线与中文 approval-multiline",
    screenName: "approval-multiline",
    command: MULTILINE_COMMAND,
    mustContain: ["cat > sample.md <<'EOF'", "| second column", "╌╌╌╌╌╌╌╌", "nested row", "Do you want to proceed?"],
  },
  {
    label: "下虚线后带风险提示行 approval-warning",
    screenName: "approval-warning",
    command: 'touch "$(date +%F).log" && rm -rf ./demo-data',
    mustContain: [
      'touch "$(date +%F).log" && rm -rf ./demo-data',
      "The files touch may change or delete aren't known until it runs",
      "Do you want to proceed?",
    ],
  },
])("第 1–3、5 条：实录命令框可点（$label），Yes 与 No 选号准确且原文不含选项与页脚", ({ screenName, command, mustContain }) => {
  const msg = `approve Bash: ${command.replace(/\s+/gu, " ").trim()}`;
  const box = expectClickable(claudeScreen(screenName), terminalWith(msg));
  expect(box.tool).toBe("Bash");
  expect({ allow: box.allowOption, deny: box.denyOption }).toEqual({ allow: 1, deny: 4 });
  expect(box.shown).toBe(box.original);
  for (const snippet of mustContain) {
    expect(box.original).toContain(snippet);
  }
  for (const excluded of ["1. Yes", "always allow", "don't ask again", "switch to auto mode", "4. No", "tab to amend", "esc to cancel", "● Bash"]) {
    expect(box.original).not.toContain(excluded);
  }
});

it.each([
  {
    label: "仓库内单处改动 approval-edit-single",
    screenName: "approval-edit-single",
    fullPath: `${CWD}/inventory.txt`,
    mustContain: ["Edit file", "inventory.txt", "2 -count: 4", "2 +count: 7", "Do you want to make this edit to inventory.txt?"],
  },
  {
    label: "上级相对路径改动 approval-edit-far",
    screenName: "approval-edit-far",
    fullPath: "/var/tmp/quilt-sample/list.txt",
    mustContain: ["Edit file", "../../../../../../var/tmp/quilt-sample/list.txt", "1 -one = 1", "1 +one = 100", "Do you want to make this edit to list.txt?"],
  },
])("第 1、2、4、5 条：实录改文件框可点（$label），自动放行项既不是 allow 也不是 deny", ({ screenName, fullPath, mustContain }) => {
  const box = expectClickable(claudeScreen(screenName), terminalWith(`approve Update: ${fullPath}`));
  expect(box.tool).toBe("Update");
  expect({ allow: box.allowOption, deny: box.denyOption }).toEqual({ allow: 1, deny: 3 });
  expect(box.shown).toBe(box.original);
  for (const snippet of mustContain) {
    expect(box.original).toContain(snippet);
  }
  for (const excluded of ["1. Yes", "accept edits", "3. No", "tab to amend", "esc to cancel", "● Update"]) {
    expect(box.original).not.toContain(excluded);
  }
});

it("第 1、2、4、5 条：实录带右侧改动栏的改文件框（approval-edit-panel，中文按两列算）切掉改动栏后可点", () => {
  const box = expectClickable(
    claudeScreen("approval-edit-panel"),
    terminalWith(`approve Update: ${CWD}/paint.txt`),
  );
  expect(box.tool).toBe("Update");
  expect({ allow: box.allowOption, deny: box.denyOption }).toEqual({ allow: 1, deny: 3 });
  expect(box.shown).toBe(box.original);
  expect(box.original).toContain("-colour = red");
  expect(box.original).toContain("+colour = blue");
  expect(box.original).toContain("把蓝色积木放回木盒");
  expect(box.original).toContain("Do you want to make this edit to paint.txt?");
  for (const panelText of ["file changed", "no commits yet", "untracked", "│", "✕", "1. Yes", "accept edits"]) {
    expect(box.original).not.toContain(panelText);
  }
});

it("第 1、2、4 条（改动）：Write 覆盖框有增删行、新建框有内容时均可点", () => {
  const base = claudeScreen("approval-overwrite-eol");
  const overwriteScreen = replaceOnce(
    base,
    `${DASH_200}\n${DASH_200}`,
    `${DASH_200}\n 1 -uno\n 1 +dos\n${DASH_200}`,
  );
  const createScreen = replaceOnce(
    replaceOnce(
      replaceOnce(base, "\n Overwrite file\n", "\n Create file\n"),
      " Do you want to overwrite crlf.txt?",
      " Do you want to create crlf.txt?",
    ),
    `${DASH_200}\n${DASH_200}`,
    `${DASH_200}\n 1  uno\n 2  dos\n${DASH_200}`,
  );
  const terminal = terminalWith(`approve Write: ${CWD}/crlf.txt`);
  const overwriteBox = expectClickable(overwriteScreen, terminal);
  const createBox = expectClickable(createScreen, terminal);
  expect({ tool: overwriteBox.tool, allow: overwriteBox.allowOption, deny: overwriteBox.denyOption }).toEqual({
    tool: "Write",
    allow: 1,
    deny: 3,
  });
  expect({ tool: createBox.tool, allow: createBox.allowOption, deny: createBox.denyOption }).toEqual({
    tool: "Write",
    allow: 1,
    deny: 3,
  });
});

it("第 3 条（改动）：框上方并排列着两条等待中的命令，照常可点", () => {
  const parallel = replaceOnce(
    claudeScreen("approval"),
    "● Bash(touch demo.txt && ls)\n  ⎿  Waiting…",
    "● Bash(touch demo.txt && ls)\n  ⎿  Waiting…\n\n● Bash(echo second-command)\n  ⎿  Waiting…",
  );
  const box = expectClickable(parallel, terminalWith("approve Bash: touch demo.txt && ls"));
  expect(box.tool).toBe("Bash");
  expect(box.original).toContain("touch demo.txt && ls");
  expect(box.original).not.toContain("second-command");
});

it("第 3 条（改动）：命令框标题带 · from the … agent 照认，shown 里保留", () => {
  const fromAgent = replaceOnce(
    claudeScreen("approval"),
    "\n Bash command\n",
    "\n Bash command · from the Explore agent\n",
  );
  const box = expectClickable(fromAgent, terminalWith("approve Bash: touch demo.txt && ls"));
  expect(box.tool).toBe("Bash");
  expect(box.original).toContain("Bash command · from the Explore agent");
  expect(box.shown).toContain("Bash command · from the Explore agent");
});

it("认同一个框（改动）：光标挪到别的选项、框上面的滚动内容变了，仍是同一个框", () => {
  const base = claudeScreen("approval");
  const movedAndScrolled = replaceOnce(
    replaceOnce(
      replaceOnce(base, "● Bash(touch demo.txt && ls)", "● Read(README.md)\n  ⎿  Read 12 lines\n\n● Bash(touch demo.txt && ls)"),
      "\n ❯ 1. Yes\n",
      "\n   1. Yes\n",
    ),
    "\n   4. No\n",
    "\n ❯ 4. No\n",
  );
  const terminal = terminalWith("approve Bash: touch demo.txt && ls");
  const card = expectClickable(base, terminal);
  const now = expectClickable(movedAndScrolled, terminal);
  expect(isSameApprovalBox(card, now)).toBe(true);
});

it("认同一个框（改动）：同一个文件换了另一处（改动内容不同或行号不同、路径一样），不是同一个框", () => {
  const base = claudeScreen("approval-edit-single");
  const terminal = terminalWith(`approve Update: ${CWD}/inventory.txt`);
  const card = expectClickable(base, terminal);

  const differentContent = expectClickable(
    replaceOnce(base, " 2 +count: 7\n", " 2 +count: 9\n"),
    terminal,
  );
  const differentLines = expectClickable(
    replaceOnce(
      base,
      " 1  item: rope\n 2 -count: 4\n 2 +count: 7\n 3\n 4  item: lamp\n 5  count: 2",
      " 11  item: rope\n 12 -count: 4\n 12 +count: 7\n 13\n 14  item: lamp\n 15  count: 2",
    ),
    terminal,
  );
  expect(isSameApprovalBox(card, differentContent)).toBe(false);
  expect(isSameApprovalBox(card, differentLines)).toBe(false);
});

it("认同一个框（改动）：只换显示不换比对，shown 相同但原文不同时不是同一个框", () => {
  const base = claudeScreen("approval");
  const withOwnHome = expectClickable(
    replaceOnce(base, "\n touch demo.txt && ls\n", "\n ls /home/dev/demo-repo\n"),
    terminalWith("approve Bash: ls /home/dev/demo-repo"),
  );
  expect(withOwnHome.shown).toContain(`ls ${MARKER}/demo-repo`);
  const differentOriginal: ApprovalBox = {
    ...withOwnHome,
    original: replaceOnce(withOwnHome.original, "/home/dev/demo-repo", `${MARKER}/demo-repo`),
  };
  expect(withOwnHome.shown).toBe(differentOriginal.shown);
  expect(withOwnHome.original).not.toBe(differentOriginal.original);
  expect(isSameApprovalBox(withOwnHome, differentOriginal)).toBe(false);
});

it("认同一个框：原文相同但工具不同，不是同一个框", () => {
  const card = expectClickable(claudeScreen("approval-edit-single"), terminalWith(`approve Update: ${CWD}/inventory.txt`));
  const otherTool: ApprovalBox = { ...card, tool: "Write" };
  expect(otherTool.original).toBe(card.original);
  expect(otherTool.tool).not.toBe(card.tool);
  expect(isSameApprovalBox(card, otherTool)).toBe(false);
});

it.each([
  { label: "正好 8000 字可点", length: 8000, expected: { ok: true, length: 8000 } },
  { label: "8001 字判只读 too-long", length: 8001, expected: { ok: false, reason: "too-long" } },
])("卡面长度边界（$label）", ({ length, expected }) => {
  const base = claudeScreen("approval-edit-single");
  const terminal = terminalWith(`approve Update: ${CWD}/inventory.txt`);
  const baseBox = expectClickable(base, terminal);
  const sampleRow = ` 10 +r = "${"x".repeat(65)}"`;
  const rowCount = Math.floor((length - baseBox.shown.length - 10) / (sampleRow.length + 1));
  const chunkRows = repeatIndexes(rowCount).map(() => sampleRow);
  const remaining = length - baseBox.shown.length - chunkRows.length * (sampleRow.length + 1);
  const padded = replaceOnce(
    base,
    " 2 +count: 7",
    ` 2 +count: 7\n${chunkRows.join("\n")}\n ${"x".repeat(remaining - 2)}`,
  );
  const reading = readApprovalBox(padded, terminal);
  expect(reading.ok ? { ok: true, length: reading.box.shown.length } : reading).toEqual(expected);
});

it("路径解析（Windows 工作目录相对路径）", () => {
  const terminal = terminalWith("approve Update: C:\\work\\demo-repo\\inventory.txt", {
    cwd: "C:\\work\\demo-repo",
    homeDir: "C:\\Users\\dev",
  });
  expect(readApprovalBox(claudeScreen("approval-edit-single"), terminal).ok).toBe(true);
});

it.each([
  {
    label: "POSIX 调用行以 ~/ 开头指向同一文件判 pending",
    cwd: CWD,
    homeDir: HOME,
    boxPath: "inventory.txt",
    targetPath: `${CWD}/inventory.txt`,
    extraCall: "● Update(~/demo-repo/inventory.txt)",
  },
  {
    label: "Windows 调用行以 ~\\ 开头指向同一文件判 pending",
    cwd: "C:\\Users\\dev\\demo-repo",
    homeDir: "C:\\Users\\dev",
    boxPath: "inventory.txt",
    targetPath: "C:\\Users\\dev\\demo-repo\\inventory.txt",
    extraCall: "● Update(~\\demo-repo\\inventory.txt)",
  },
  {
    label: "调用行恰好为 ~ 指向同一主目录判 pending",
    cwd: HOME,
    homeDir: HOME,
    boxPath: ".",
    targetPath: HOME,
    extraCall: "● Update(~)",
  },
])("路径解析（$label）", ({ cwd, homeDir, boxPath, targetPath, extraCall }) => {
  const base = claudeScreen("approval-edit-single");
  const single =
    boxPath === "inventory.txt"
      ? base
      : replaceOnce(
          replaceOnce(base, "● Update(inventory.txt)", `● Update(${boxPath})`),
          "\n Edit file\n inventory.txt\n",
          `\n Edit file\n ${boxPath}\n`,
        );
  const terminal = terminalWith(`approve Update: ${targetPath}`, { cwd, homeDir });
  expect(readApprovalBox(single, terminal).ok).toBe(true);
  expect(readApprovalBox(`${extraCall}\n\n${single}`, terminal)).toEqual({
    ok: false,
    reason: "pending",
  });
});

it.each([
  {
    label: "6 段紧凑拼接匹配判 pending",
    wrappedCall: "● Update(a/\n  b/\n  c/\n  d/\n  e/\n  inventory.txt)",
    boxPath: "a/b/c/d/e/inventory.txt",
    expected: { ok: false, reason: "pending" },
  },
  {
    label: "6 段空格拼接匹配判 pending",
    wrappedCall: "● Update(a\n  b\n  c\n  d\n  e\n  f.txt)",
    boxPath: "a b c d e f.txt",
    expected: { ok: false, reason: "pending" },
  },
  {
    label: "6 段混合拼接不再枚举匹配，照常可点",
    wrappedCall: "● Update(a/\n  b\n  c/\n  d/\n  e/\n  f.txt)",
    boxPath: "a/b c/d/e/f.txt",
    expected: { ok: true },
  },
  {
    label: "5 段混合拼接仍枚举匹配判 pending",
    wrappedCall: "● Update(a/\n  b\n  c/\n  d/\n  f.txt)",
    boxPath: "a/b c/d/f.txt",
    expected: { ok: false, reason: "pending" },
  },
])("转录调用折行超过 5 行的拼接边界（$label）", ({ wrappedCall, boxPath, expected }) => {
  const base = claudeScreen("approval-edit-single");
  const single = replaceOnce(
    replaceOnce(base, "● Update(inventory.txt)", wrappedCall),
    "\n Edit file\n inventory.txt\n",
    `\n Edit file\n ${boxPath}\n`,
  );
  const terminal = terminalWith(`approve Update: ${CWD}/${boxPath}`);
  expect(readApprovalBox(single, terminal).ok).toBe(true);
  const reading = readApprovalBox(`${wrappedCall}\n\n${single}`, terminal);
  expect(reading.ok ? { ok: true } : reading).toEqual(expected);
});
