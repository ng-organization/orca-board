import type { ApprovalQuestionDetail } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { FileChangeEvidence } from "../question-observed-command-match.ts";
import { planApprovalKeysForScreen } from "../question-observed-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

// 真 Claude Code 2.1.356 录的批准框（claude-screens/approval-*.txt，只换掉本机路径）。见 #1767。

const repeated = (count: number, word: (n: number) => string): readonly string[] =>
  [...Array(count).keys()].map((at) => word(at + 1));

const MULTILINE = [
  "cat > sample.md <<'EOF'",
  `wide row: ${repeated(30, (n) => `tile${String(n)}-of-the-quilt`).join(" ")}`,
  `https://files.example.org/${repeated(30, (n) => `part${String(n)}-`).join("")}`,
  "蓝色积木按大小排好再放回木盒里".repeat(9),
  "| second column",
  "╌╌╌╌╌╌╌╌",
  "",
  "    nested row",
  "EOF",
].join("\n");
const WRAPPED = `touch two.txt && echo ${repeated(20, (n) => `pebble${String(n)}-inside-the-jar`).join(" ")} `;
const WARNED = 'touch "$(date +%F).log" && rm -rf ./demo-data';
function bash(command: string, description: string): ApprovalQuestionDetail {
  return { toolName: "Bash", summary: command, command, inputPreview: JSON.stringify({ command, description }), suggestions: [] };
}

function edit(filePath: string, toolName = "Edit"): ApprovalQuestionDetail {
  return {
    toolName, summary: filePath, command: null,
    inputPreview: JSON.stringify({ file_path: filePath, old_string: "charlie = 3", new_string: "charlie = 30" }),
    suggestions: [],
  };
}

function plan(screen: string, detail: ApprovalQuestionDetail): string {
  const result = planApprovalKeysForScreen(screen, detail, { kind: "approval", decision: "allow" });
  return result.ok ? result.keys.join(" ") : result.reason;
}

const MULTI_CARD = bash(MULTILINE, "Write sample.md with the pasted test content");

it("折行、空行、缩进、命令里带虚线和竖线的多行命令，对得上自己那张卡", () => {
  expect(plan(claudeScreen("approval-multiline"), MULTI_CARD)).toBe("enter");
});

it("一行长命令折成几行（框左边带竖线），对得上自己那张卡", () => {
  expect(plan(claudeScreen("approval-wrapped"), bash(WRAPPED, "Create empty two.txt and echo a test line"))).toBe("enter");
});

it("框下面多一行警告，对得上自己那张卡", () => {
  expect(plan(claudeScreen("approval-warning"), bash(WARNED, "Create today's dated log file and remove ./demo-data"))).toBe("enter");
});

it("折行处多一个、少一个字或空格，一个键都不按", () => {
  const screen = claudeScreen("approval-multiline");
  for (const [which, command] of [
    ["折在词中间处多一个空格", MULTILINE.replace("part25-part26", "part25-part 26")],
    ["折行处的空格换成两个", MULTILINE.replace("tile9-of-the-quilt tile10", "tile9-of-the-quilt   tile10")],
    ["折行处少了空格", MULTILINE.replace("tile9-of-the-quilt tile10", "tile9-of-the-quilttile10")],
    ["少一个空行", MULTILINE.replace("\n\n", "\n")],
    ["缩进不同", MULTILINE.replace("    nested", "  nested")],
    ["少了竖线开头那个字符", MULTILINE.replace("| second", "second")],
  ] as const) {
    expect(command, which).not.toBe(MULTILINE);
    expect(plan(screen, bash(command, "Write sample.md with the pasted test content")), which).toBe("command_mismatch");
  }
});

it("没折满的两行不许拼成一个词", () => {
  const screen = claudeScreen("approval").replace(" touch demo.txt && ls\n", " │ rm -rf ./demo\n │ cache\n");
  const card = bash("rm -rf ./democache", "Create demo.txt and list directory contents");
  expect(plan(screen, card)).toBe("command_mismatch");
});

it("超过一屏、顶上滚出画面的命令，一个键都不按", () => {
  const command = ["cat > tall.md <<'EOF'", ...repeated(160, (n) => `line ${String(n)} fine`), "EOF"].join("\n");
  expect(plan(claudeScreen("approval-scrolled"), bash(command, "Write tall.md"))).not.toBe("enter");
});

it("同一个文件并排改两处：框停在前一处，卡是后一处，一个键都不按", () => {
  expect(plan(claudeScreen("approval-edit"), edit("/demo/demo-repo/notes.txt")), "仓库里的文件").toBe("command_mismatch");
  // 框上写 ../../../../../../var/tmp/…，里面含着整条路径。
  expect(plan(claudeScreen("approval-edit-far"), edit("/var/tmp/quilt-sample/list.txt")), "离得远的文件").toBe("command_mismatch");
  const fullPath = claudeScreen("approval-edit-far").replace("../../../../../../var/tmp", "/var/tmp");
  expect(plan(fullPath, edit("/var/tmp/quilt-sample/list.txt")), "改动：框上写整条路径也分不清是哪一处").toBe("command_mismatch");
});

it("改文件的框带着点击时读到的依据：只认同一个工具的框标题和整条一样的路径", () => {
  const press = (screen: string, fileChange: FileChangeEvidence): string => {
    const result = planApprovalKeysForScreen(screen, edit(fileChange.filePath), { kind: "approval", decision: "allow" }, fileChange);
    return result.ok ? result.keys.join(" ") : result.reason;
  };
  const known = { toolName: "Edit", filePath: "/demo/demo-repo/notes.txt", cwd: "/demo/demo-repo", homeDir: undefined };
  const screen = claudeScreen("approval-edit");
  expect(press(screen, known)).toBe("enter");
  expect(press(screen.replace(" Edit file\n", " Create file\n"), known), "改动：标题是新建文件的").toBe("command_mismatch");
  expect(press(screen.replace(" notes.txt\n", " notes\n .txt\n"), known), "改动：路径折成两行").toBe("command_mismatch");
  expect(press(screen, { ...known, cwd: "/demo" }), "目录不对").toBe("command_mismatch");
});

it("2.1.356 录的改一处、并排改两处：没有点击时的依据一个键都不按，有依据时按框上那个文件认", () => {
  const known = { toolName: "Edit", filePath: "/demo/demo-repo/inventory.txt", cwd: "/demo/demo-repo", homeDir: undefined };
  for (const name of ["approval-edit-single", "approval-edit-double"]) {
    const screen = claudeScreen(name);
    expect(plan(screen, edit(known.filePath)), name).toBe("command_mismatch");
    const result = planApprovalKeysForScreen(screen, edit(known.filePath), { kind: "approval", decision: "allow" }, known);
    expect(result, name).toEqual({ ok: true, keys: ["enter"] });
  }
});

it("读文件的框：卡上的路径只是框里路径的一部分，一个键都不按", () => {
  const screen = claudeScreen("approval")
    .replace(" Bash command\n Create demo.txt and list directory contents\n", " Read file\n")
    .replace(" touch demo.txt && ls\n", " Read(/demo/outside/notes.txt.bak)\n");
  const read = (path: string): ApprovalQuestionDetail => ({ ...edit(path, "Read"), inputPreview: JSON.stringify({ file_path: path }) });
  expect(plan(screen, read("/demo/outside/notes.txt.bak")), "自己那张").toBe("enter");
  expect(plan(screen, read("/demo/outside/notes.txt")), "只是一部分").toBe("command_mismatch");
  expect(plan(screen, read("/outside/notes.txt.bak")), "只是后半段").toBe("command_mismatch");
});
