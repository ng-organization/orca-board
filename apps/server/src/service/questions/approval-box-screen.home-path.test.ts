import { expect, it } from "vitest";
import { readApprovalBox, type ApprovalBox, type ApprovalTerminal } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

const MARKER = "〈HOME〉";
const OWN_HOME = "/home/dev";
const OTHER_HOME = "/home/other";
const REPO_CWD = `${OWN_HOME}/demo-repo`;
const DASH_200 = "╌".repeat(200);

function homeTerminal(message: string, homeDir: string | undefined = OWN_HOME): ApprovalTerminal {
  return {
    state: "blocked",
    kind: "permission",
    message,
    cwd: REPO_CWD,
    homeDir,
  };
}

function swapFragment(text: string, target: string, next: string): string {
  if (!text.includes(target)) {
    throw new Error(`画面里未找到片段：${target}`);
  }
  return text.replace(target, () => next);
}

function mustReadBox(screen: string, terminal: ApprovalTerminal): ApprovalBox {
  const res = readApprovalBox(screen, terminal);
  if (!res.ok) {
    throw new Error(`预期主目录用例可点，实际只读：${res.reason}`);
  }
  return res.box;
}

function wrappedBashScreen(rows: readonly string[]): string {
  const base = claudeScreen("approval-wrapped");
  const top = base.indexOf(DASH_200);
  const bottom = base.lastIndexOf(DASH_200);
  if (top < 0 || bottom <= top) {
    throw new Error("approval-wrapped 虚线不完整");
  }
  return `${base.slice(0, top + DASH_200.length)}\n${rows.join("\n")}\n${base.slice(bottom)}`;
}

it("第 5 条（改动）：命令段含自己主目录且无 ~ 时能点并换成记号（original 保留原文），改文件框正文含自己主目录判 home-path", () => {
  const noTildeInOptions = swapFragment(claudeScreen("approval"), "~/demo-repo", "/var/tmp/demo-repo");
  const screen = swapFragment(
    noTildeInOptions,
    "\n touch demo.txt && ls\n",
    `\n cat ${OWN_HOME}/demo-repo/notes.txt\n`,
  );
  const box = mustReadBox(screen, homeTerminal(`approve Bash: cat ${OWN_HOME}/demo-repo/notes.txt`));
  expect(box.shown).toContain(`cat ${MARKER}/demo-repo/notes.txt`);
  expect(box.shown).not.toContain(OWN_HOME);
  expect(box.shown.replace(/\s+/gu, "")).not.toContain(OWN_HOME);
  expect(box.original).toContain(`cat ${OWN_HOME}/demo-repo/notes.txt`);

  const editWithOwnHome = swapFragment(
    claudeScreen("approval-edit-single"),
    " 2 +count: 7",
    ` 2 +dir: ${OWN_HOME}/demo-repo`,
  );
  expect(readApprovalBox(editWithOwnHome, homeTerminal(`approve Update: ${REPO_CWD}/inventory.txt`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：命令含自己主目录、选项 2 自带 ~/… 时照样能点并换成记号", () => {
  const base = claudeScreen("approval");
  expect(base).toContain("~/demo-repo from this project");
  const screen = swapFragment(
    base,
    "\n touch demo.txt && ls\n",
    `\n ls -la ${OWN_HOME}/demo-repo\n`,
  );
  const box = mustReadBox(screen, homeTerminal(`approve Bash: ls -la ${OWN_HOME}/demo-repo`));
  expect(box.shown).toContain(`ls -la ${MARKER}/demo-repo`);
  expect(box.shown.replace(/\s+/gu, "")).not.toContain(OWN_HOME);
  expect(box.original).toContain(`ls -la ${OWN_HOME}/demo-repo`);
});

it("第 3、4、5 条（改动）：msg 是原文能点，同一张画面配换成记号的 msg 判 mismatch（拿换过的字去比必红）", () => {
  const bashScreen = swapFragment(
    claudeScreen("approval"),
    "\n touch demo.txt && ls\n",
    `\n ls ${OWN_HOME}/demo-repo\n`,
  );
  expect(readApprovalBox(bashScreen, homeTerminal(`approve Bash: ls ${OWN_HOME}/demo-repo`)).ok).toBe(true);
  expect(readApprovalBox(bashScreen, homeTerminal(`approve Bash: ls ${MARKER}/demo-repo`))).toEqual({
    ok: false,
    reason: "mismatch",
  });

  const editScreen = claudeScreen("approval-edit-single");
  expect(readApprovalBox(editScreen, homeTerminal(`approve Update: ${REPO_CWD}/inventory.txt`)).ok).toBe(true);
  expect(readApprovalBox(editScreen, homeTerminal("approve Update: ~/demo-repo/inventory.txt"))).toEqual({
    ok: false,
    reason: "mismatch",
  });
});

it("第 5 条（改动）：说明段或命令段有 ~ 与命令段自己主目录同现均能点并换成记号；说明段含自己主目录判 home-path", () => {
  const base = claudeScreen("approval");
  const splitAcrossSegments = swapFragment(
    swapFragment(base, "\n Create demo.txt and list directory contents\n", "\n Copy notes into ~/archive\n"),
    "\n touch demo.txt && ls\n",
    `\n cp ${OWN_HOME}/notes.txt /tmp/notes.txt\n`,
  );
  const box = mustReadBox(
    splitAcrossSegments,
    homeTerminal(`approve Bash: cp ${OWN_HOME}/notes.txt /tmp/notes.txt`),
  );
  expect(box.shown).toContain("Copy notes into ~/archive");
  expect(box.shown).toContain(`cp ${MARKER}/notes.txt /tmp/notes.txt`);

  const mixedInCommand = swapFragment(
    base,
    "\n touch demo.txt && ls\n",
    `\n cp ${OWN_HOME}/notes.txt ~/archive/notes.txt\n`,
  );
  const mixedBox = mustReadBox(
    mixedInCommand,
    homeTerminal(`approve Bash: cp ${OWN_HOME}/notes.txt ~/archive/notes.txt`),
  );
  expect(mixedBox.shown).toContain(`cp ${MARKER}/notes.txt ~/archive/notes.txt`);
  expect(mixedBox.shown).not.toContain(OWN_HOME);

  const mixedInDescription = swapFragment(
    base,
    "\n Create demo.txt and list directory contents\n",
    `\n Copy ${OWN_HOME}/notes.txt to ~/archive\n`,
  );
  expect(readApprovalBox(mixedInDescription, homeTerminal("approve Bash: touch demo.txt && ls"))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：提示行那段与命令段分开判断主目录与 ~，提示行同段混有主目录和 ~ 时判 home-path", () => {
  const warningBase = claudeScreen("approval-warning");
  const warningCmd = 'touch "$(date +%F).log" && rm -rf ./demo-data';
  const splitCmdAndPrompt = swapFragment(
    swapFragment(warningBase, ` ${warningCmd}\n`, ` ls ${OWN_HOME}/demo-repo\n`),
    " The files touch may change or delete aren't known until it runs",
    " The files under ~/demo-repo aren't known until it runs",
  );
  expect(readApprovalBox(splitCmdAndPrompt, homeTerminal(`approve Bash: ls ${OWN_HOME}/demo-repo`)).ok).toBe(true);

  const mixedInPrompt = swapFragment(
    warningBase,
    " The files touch may change or delete aren't known until it runs",
    ` The files under ${OWN_HOME}/demo-repo and ~/archive aren't known`,
  );
  expect(readApprovalBox(mixedInPrompt, homeTerminal(`approve Bash: ${warningCmd}`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：没有任何主目录的框，原文带 ~ 照样能点", () => {
  const tildeOnly = swapFragment(
    swapFragment(claudeScreen("approval"), "\n Create demo.txt and list directory contents\n", "\n List ~/demo-repo\n"),
    "\n touch demo.txt && ls\n",
    "\n ls -la ~/demo-repo\n",
  );
  const box = mustReadBox(tildeOnly, homeTerminal("approve Bash: ls -la ~/demo-repo"));
  expect(box.original).toContain("ls -la ~/demo-repo");
  expect(box.shown).toBe(box.original);
});

it.each([
  { label: "别人的主目录 /home/other", pathInText: `${OTHER_HOME}/demo.txt` },
  { label: "/root 路径", pathInText: "/root/secret.txt" },
])("第 5 条（改动）：命令框或改文件框出现$label 判只读 home-path", ({ pathInText }) => {
  const bashBase = claudeScreen("approval");
  expect(readApprovalBox(bashBase, homeTerminal("approve Bash: touch demo.txt && ls")).ok).toBe(true);
  const badBash = swapFragment(bashBase, "\n touch demo.txt && ls\n", `\n cat ${pathInText}\n`);
  expect(readApprovalBox(badBash, homeTerminal(`approve Bash: cat ${pathInText}`))).toEqual({
    ok: false,
    reason: "home-path",
  });

  const editBase = claudeScreen("approval-edit-single");
  expect(readApprovalBox(editBase, homeTerminal(`approve Update: ${REPO_CWD}/inventory.txt`)).ok).toBe(true);
  const badEdit = swapFragment(editBase, " 2 +count: 7", ` 2 +file: ${pathInText}`);
  expect(readApprovalBox(badEdit, homeTerminal(`approve Update: ${REPO_CWD}/inventory.txt`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：自己主目录的路径在折行处断开判只读 home-path，不把半截路径放上卡", () => {
  const optRows = [` │ echo "${"a".repeat(181)} /opt/de`, ' │ v/demo-repo/notes.txt"'];
  const optMsg = `approve Bash: echo "${"a".repeat(181)} /opt/dev/demo-repo/notes.txt"`;
  expect(readApprovalBox(wrappedBashScreen(optRows), homeTerminal(optMsg)).ok).toBe(true);

  const splitInUser = [` │ echo "${"a".repeat(180)} /home/de`, ' │ v/demo-repo/notes.txt"'];
  const splitInUserMsg = `approve Bash: echo "${"a".repeat(180)} ${OWN_HOME}/demo-repo/notes.txt"`;
  expect(readApprovalBox(wrappedBashScreen(splitInUser), homeTerminal(splitInUserMsg))).toEqual({
    ok: false,
    reason: "home-path",
  });

  const splitAfterHome = [` │ echo "${"a".repeat(182)} /home/`, ' │ dev/demo-repo/notes.txt"'];
  const splitAfterHomeMsg = `approve Bash: echo "${"a".repeat(182)} ${OWN_HOME}/demo-repo/notes.txt"`;
  expect(readApprovalBox(wrappedBashScreen(splitAfterHome), homeTerminal(splitAfterHomeMsg))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  {
    label: "他人主目录 ../../../../../../home/other/list.txt",
    relPath: "../../../../../../home/other/list.txt",
    resolvedPath: `${OTHER_HOME}/list.txt`,
  },
  {
    label: "/root 路径 ../../../../../../root/list.txt",
    relPath: "../../../../../../root/list.txt",
    resolvedPath: "/root/list.txt",
  },
])("第 5 条（改动）：改文件框（approval-edit-far）上级相对路径指向$label 判只读 home-path", ({ relPath, resolvedPath }) => {
  const farBase = claudeScreen("approval-edit-far");
  expect(readApprovalBox(farBase, homeTerminal("approve Update: /var/tmp/quilt-sample/list.txt")).ok).toBe(true);
  const mutated = swapFragment(
    farBase,
    "\n ../../../../../../var/tmp/quilt-sample/list.txt\n",
    `\n ${relPath}\n`,
  );
  expect(readApprovalBox(mutated, homeTerminal(`approve Update: ${resolvedPath}`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：改文件框写 ../../other/list.txt（框内无 /home 字样，按 cwd 解析后落在他人主目录）判只读 home-path", () => {
  const farBase = claudeScreen("approval-edit-far");
  expect(readApprovalBox(farBase, homeTerminal("approve Update: /var/tmp/quilt-sample/list.txt")).ok).toBe(true);
  const mutated = swapFragment(
    farBase,
    "\n ../../../../../../var/tmp/quilt-sample/list.txt\n",
    "\n ../../other/list.txt\n",
  );
  expect(readApprovalBox(mutated, homeTerminal(`approve Update: ${OTHER_HOME}/list.txt`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it.each([
  { command: "cat ../../../root/a.txt" },
  { command: "cat ../../home/other/a.txt" },
])("第 5 条（改动）：命令框出现 ../ 相对前缀的主目录或 root 路径（$command）判只读 home-path", ({ command }) => {
  const bashBase = claudeScreen("approval");
  expect(readApprovalBox(bashBase, homeTerminal("approve Bash: touch demo.txt && ls")).ok).toBe(true);
  const mutated = swapFragment(bashBase, "\n touch demo.txt && ls\n", `\n ${command}\n`);
  expect(readApprovalBox(mutated, homeTerminal(`approve Bash: ${command}`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：Bash 框提示行单独带自己主目录判只读 home-path", () => {
  const warningBase = claudeScreen("approval-warning");
  const warningMsg = 'approve Bash: touch "$(date +%F).log" && rm -rf ./demo-data';
  const promptLine = " The files touch may change or delete aren't known until it runs";
  const safePrompt = swapFragment(warningBase, promptLine, " The files under /var/tmp/demo-repo aren't known");
  expect(readApprovalBox(safePrompt, homeTerminal(warningMsg)).ok).toBe(true);

  const ownPrompt = swapFragment(warningBase, promptLine, ` The files under ${OWN_HOME}/demo-repo aren't known`);
  expect(readApprovalBox(ownPrompt, homeTerminal(warningMsg))).toEqual({
    ok: false,
    reason: "home-path",
  });
});

it("第 5 条（改动）：改文件框路径行写成自己主目录下的整条绝对路径判只读 home-path", () => {
  const editBase = claudeScreen("approval-edit-single");
  const withEditPath = (filePath: string): string =>
    swapFragment(
      swapFragment(editBase, "● Update(inventory.txt)", `● Update(${filePath})`),
      "\n Edit file\n inventory.txt\n",
      `\n Edit file\n ${filePath}\n`,
    );
  const safeAbsPath = "/var/tmp/demo-repo/inventory.txt";
  expect(readApprovalBox(withEditPath(safeAbsPath), homeTerminal(`approve Update: ${safeAbsPath}`)).ok).toBe(true);

  const ownAbsPath = `${REPO_CWD}/inventory.txt`;
  expect(readApprovalBox(withEditPath(ownAbsPath), homeTerminal(`approve Update: ${ownAbsPath}`))).toEqual({
    ok: false,
    reason: "home-path",
  });
});
