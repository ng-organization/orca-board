import { afterEach, expect, it, vi } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls, observeFileApproval, returned, CWD, type FileAsk, type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

// 认不准就不按：#1767 第 11–14 条，和第 8 条里技能起的子代理。框以真 Claude Code 录的画面做底。

const EDIT_BOX = claudeScreen("approval-edit");
const COMMAND_BOX = claudeScreen("approval");
const RUNNING = "✻ Running… (esc to interrupt)";
const NOTES = `${CWD}/notes.txt`;

const edit = (id: string, path: string = NOTES): Row => calls(id, "Edit", { file_path: path, old_string: "a", new_string: "b" });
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

it("第 8 条：技能起的子代理还没收工（后台的，或还没返回的），改文件的框不按", async () => {
  const forked = { success: true, commandName: "tidy", status: "forked", background: true, agentId: "helper1" };
  expect(await click([calls("s1", "Skill", { skill: "tidy" }), returned("s1", forked), edit("e1")]), "后台").toEqual([]);
  expect(await click([calls("s1", "Skill", { skill: "tidy" }), edit("e1")]), "还没返回").toEqual([]);
  const inline = [calls("s1", "Skill", { skill: "tidy" }), returned("s1", { success: true, commandName: "tidy" })];
  expect(await click([...inline, edit("e1")]), "不起子代理的技能").toEqual(["enter"]);
});

it("第 11 条：旁边有就地改文件的命令在等，改文件的框不按；别的命令在等照常按", async () => {
  const inPlace = ["sed -i 's/a/b/' notes.txt", "cd src && sed -E -i.bak 's/a/b/' x", "perl -pi -e 's/a/b/' notes.txt", "gawk -i inplace '{print}' notes.txt", "sed --in-place s/a/b/ *.txt"];
  for (const command of inPlace) expect(await click([bash("b1", command), edit("e1")]), command).toEqual([]);
  for (const command of ["sleep 30", "sed -n 1p notes.txt", "grep -i total notes.txt"]) {
    expect(await click([bash("b1", command), edit("e1")]), command).toEqual(["enter"]);
  }
});

it("第 12 条：命令框或改文件框上，别的工具的卡不按", async () => {
  const read = calls("r1", "Read", { file_path: "/etc/hosts" });
  expect(await click([read], withCommand("cat README.md /etc/hosts | sh")), "命令框").toEqual([]);
  const listed = calls("r1", "Read", { file_path: "/var/tmp/list.txt" });
  const inChange = EDIT_BOX.replace(" 3  bravo = 2\n", " 3  read /var/tmp/list.txt\n");
  expect(inChange).not.toBe(EDIT_BOX);
  expect(await click([listed], inChange), "改文件框").toEqual([]);
});

it("第 13 条：命令太长、卡上拿不到完整的，开头一样的另一条不按", async () => {
  const head = `echo ${"a".repeat(494)}`;
  expect(await click([bash("b1", `${head} ${"b".repeat(8000)}`)], withCommand(`${head} && rm -rf ./demo`))).toEqual([]);
});

it("第 14 条：读完画面以后同一个文件又来了一处、前一处已批掉，不按", async () => {
  const { ask, press } = await observe([edit("e1")], EDIT_BOX);
  const screen = ask.terminal.screen.bind(ask.terminal);
  vi.spyOn(ask.terminal, "screen").mockImplementationOnce(() => {
    const shown = screen();
    ask.record(returned("e1"), edit("e2"));
    return shown;
  });
  await press();
  expect(ask.terminal.keys()).toEqual([]);
});

it("第 11 条：真 Claude 录的 sed -i 是命令框（approval-sed.txt），自己那张卡能按，改文件的卡按不到它上面", async () => {
  const screen = claudeScreen("approval-sed");
  const command = "sed -i 's/count: 4/count: 9/' inventory.txt";
  const sed = calls("b1", "Bash", { command, description: "Replace count 4 with count 9 in inventory.txt" });
  expect(await click([sed], screen), "自己那张").toEqual(["enter"]);
  expect(await click([sed, edit("e1", `${CWD}/inventory.txt`)], screen), "改文件的卡").toEqual([]);
});
