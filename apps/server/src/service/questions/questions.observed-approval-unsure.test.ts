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

it("第 9 条：命令太长、不从记录造 Bash 卡：卡不能点，硬交也一个键都不按", async () => {
  const control = observeFileApproval({
    rows: [bash("b0", "touch demo.txt && ls")],
    screens: [COMMAND_BOX, RUNNING],
    statusText: "approve Bash: touch demo.txt && ls",
  });
  opened.push(control);
  const controlCard = await control.list();
  expect(controlCard?.answerableOnBoard, "对照：画面可认出的正常命令能点").toBe(true);
  expect((await control.answer(controlCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(true);
  expect(control.terminal.keys()).toEqual(["enter"]);

  const head = `echo ${"a".repeat(494)}`;
  const ask = observeFileApproval({
    rows: [bash("b1", `${head} ${"b".repeat(8000)}`)],
    screens: [withCommand(`${head} && rm -rf ./demo`), RUNNING],
    statusText: "permission prompt",
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard, "卡不能点").toBe(false);
  for (const decision of ["allow", "deny"] as const) {
    expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision })).ok, decision).toBe(false);
  }
  expect(ask.terminal.keys()).toEqual([]);
});
