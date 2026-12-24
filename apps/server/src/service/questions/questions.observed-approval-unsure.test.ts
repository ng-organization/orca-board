import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls, observeFileApproval, type FileAsk, type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

// 认不准就不按：#1767 第 8、9 条。框以真 Claude Code 录的画面做底。

const EDIT_BOX = claudeScreen("approval-edit");
const COMMAND_BOX = claudeScreen("approval");
const RUNNING = "✻ Running… (esc to interrupt)";

const bash = (id: string, command: string): Row => calls(id, "Bash", { command, description: "Create demo.txt and list directory contents" });
const withCommand = (command: string): string => COMMAND_BOX.replace("\n touch demo.txt && ls\n", () => `\n ${command}\n`);

const opened: FileAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

async function observe(rows: readonly Row[], screen: string) {
  const ask = observeFileApproval({ rows, screens: [screen, RUNNING] });
  opened.push(ask);
  const card = await ask.list();
  if (card?.kind !== "approval" || !card.answerableOnBoard) throw new Error("前提不成立：看板没列出能点的批准卡");
  return { ask, press: () => ask.answer(card.id, { kind: "approval", decision: "allow" }) };
}

async function click(rows: readonly Row[], screen: string = EDIT_BOX): Promise<readonly string[]> {
  const { ask, press } = await observe(rows, screen);
  await press();
  return ask.terminal.keys();
}

it("第 8 条：命令框或改文件框上，别的工具的卡不按", async () => {
  const read = calls("r1", "Read", { file_path: "/etc/hosts" });
  expect(await click([read], withCommand("cat README.md /etc/hosts | sh")), "命令框").toEqual([]);
  const listed = calls("r1", "Read", { file_path: "/var/tmp/list.txt" });
  const inChange = EDIT_BOX.replace(" 3  bravo = 2\n", " 3  read /var/tmp/list.txt\n");
  expect(inChange).not.toBe(EDIT_BOX);
  expect(await click([listed], inChange), "改文件框").toEqual([]);
});

it("第 9 条：命令太长、卡上拿不到完整的，开头一样的另一条不按", async () => {
  const head = `echo ${"a".repeat(494)}`;
  expect(await click([bash("b1", `${head} ${"b".repeat(8000)}`)], withCommand(`${head} && rm -rf ./demo`))).toEqual([]);
});
