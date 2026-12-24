import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls, CWD, observeFileApproval, returned, terminalIn, type FileAsk, type FileAskSetup, type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

// 手起的 Claude 停在批准框上，看板该不该按。标准见 #1767：第 6 条改文件的框一律不按；第 8 条读文件这类卡，
// 框第一行得是自己的标题；第 9 条命令拿不全不按。画面以真 Claude Code 2.1.356 录的 claude-screens/approval*.txt
// 做底；代码改过的画面，测试名里写明「改动」。对话记录经真的读取服务读出来。

const RECORDED = claudeScreen("approval-edit");
const RECORDED_FAR = claudeScreen("approval-edit-far");
const RECORDED_SINGLE = claudeScreen("approval-edit-single");
const COMMAND_BOX = claudeScreen("approval");
const RUNNING = "● Update(notes.txt)\n\n✻ Running… (esc to interrupt)";

interface BoxChange {
  readonly path: string;
  readonly title?: string;
  readonly question?: string;
}

/** 录的那张框，只换掉框标题、框上的路径和确认句。 */
function fileBox({ path, title = "Edit file", question }: BoxChange): string {
  const name = path.split("/").at(-1) ?? path;
  const swaps = [
    ["\n Edit file\n", `\n ${title}\n`],
    ["\n notes.txt\n", `\n ${path}\n`],
    [" Do you want to make this edit to notes.txt?", ` ${question ?? `Do you want to make this edit to ${name}?`}`],
  ] as const;
  return swaps.reduce((screen, [from, to]) => {
    if (!screen.includes(from)) throw new Error(`前提不成立：录的框里没有 ${from}`);
    return screen.replace(from, () => to);
  }, RECORDED);
}

const at = (path: string): string => `${CWD}/${path}`;
const FAR_CARD = "/var/tmp/quilt-sample/list.txt";
const change = { old_string: "alpha = 1", new_string: "alpha = 10" };
const edit = (id: string, path: string = at("notes.txt")): Row => calls(id, "Edit", { file_path: path, ...change });
const multiEdit = (id: string, path: string = at("notes.txt")): Row => calls(id, "MultiEdit", { file_path: path, edits: [change] });
const write = (id: string, path: string = at("notes.txt"), content = "alpha = 10\n"): Row => calls(id, "Write", { file_path: path, content });
const notebook = (id: string, path: string = at("analysis.ipynb")): Row =>
  calls(id, "NotebookEdit", { notebook_path: path, new_source: "print(10)", cell_id: "c1", edit_mode: "replace" });

const opened: FileAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

function observe(setup: FileAskSetup): FileAsk {
  const ask = observeFileApproval(setup);
  opened.push(ask);
  return ask;
}

/** 看板上列出的、能点的那张批准卡。 */
async function listCard(ask: FileAsk): Promise<string> {
  const card = await ask.list();
  if (card?.kind !== "approval" || !card.answerableOnBoard) throw new Error("前提不成立：看板没列出能点的批准卡");
  return card.id;
}

/** 点一张已经列出的卡：后台回了什么、这一下终端收到哪些键、选中了哪一项。 */
async function press(ask: FileAsk, id: string, decision: "allow" | "deny" = "allow") {
  const keysBefore = ask.terminal.keys().length;
  const takenBefore = ask.terminal.taken().length;
  const result = await ask.answer(id, { kind: "approval", decision });
  return {
    reply: result.ok ? "ok" : result.code,
    keys: ask.terminal.keys().slice(keysBefore), taken: ask.terminal.taken().slice(takenBefore),
  };
}

const ALLOWED = { reply: "ok", keys: ["enter"], taken: [{ stop: 0, ticked: [] }] };
const NOTHING_PRESSED = { reply: "OBSERVED_SCREEN_MISMATCH", keys: [], taken: [] };
/** 「允许」「拒绝」都回「对不上」，一个键都不按。 */
const REFUSED = [NOTHING_PRESSED, NOTHING_PRESSED];

async function click(rows: readonly Row[], screen: string = RECORDED, setup: Partial<FileAskSetup> = {}) {
  const ask = observe({ rows, screens: [screen, RUNNING], ...setup });
  return press(ask, await listCard(ask));
}

async function clickBoth(rows: readonly Row[], screen: string = RECORDED, setup: Partial<FileAskSetup> = {}) {
  return [
    await click(rows, screen, setup),
    await (async () => {
      const ask = observe({ rows, screens: [screen, RUNNING], ...setup });
      return press(ask, await listCard(ask), "deny");
    })(),
  ];
}

// ---- 第 6 条：改文件的框一律不按 ----

it("第 6 条：实录的框，只有一处 Edit 在等，「允许」「拒绝」都一个键不按", async () => {
  expect(await clickBoth([edit("e1")]), "approval-edit.txt").toEqual(REFUSED);
  expect(await clickBoth([edit("e1", at("inventory.txt"))], RECORDED_SINGLE), "approval-edit-single.txt").toEqual(REFUSED);
});

it("第 6 条：实录的框，离得远的文件（框上是一长串 ../），只有一处在等也不按", async () => {
  const setup = { terminal: terminalIn(CWD) };
  expect(await clickBoth([edit("e1", FAR_CARD)], RECORDED_FAR, setup)).toEqual(REFUSED);
});

it("第 6 条：改动——只有一处的 MultiEdit、新建 Write、覆盖 Write、NotebookEdit、内容很长的 Write，都不按", async () => {
  const created = fileBox({ path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?" });
  const overwritten = fileBox({ path: "notes.txt", title: "Overwrite file", question: "Do you want to overwrite notes.txt?" });
  for (const [which, rows, screen] of [
    ["MultiEdit", [multiEdit("m1")], RECORDED],
    ["新建 Write", [write("w1")], created],
    ["覆盖 Write", [write("w1")], overwritten],
    ["NotebookEdit", [notebook("n1")], fileBox({ path: "analysis.ipynb", title: "Edit notebook" })],
    ["内容很长的 Write", [write("w1", at("notes.txt"), "charlie = 3\n".repeat(800))], created],
  ] as const) {
    expect(await clickBoth(rows, screen), which).toEqual(REFUSED);
  }
});

it("第 6 条：旁边的调用是早先改完的、读和跑命令的、改别的文件的，都不按", async () => {
  const around = [
    edit("e0"), returned("e0"),
    calls("b1", "Bash", { command: "sleep 30", description: "Wait" }),
    calls("r1", "Read", { file_path: at("notes.txt") }),
    edit("e1"),
  ];
  expect(await clickBoth(around), "早先改完的和读、跑命令的").toEqual(REFUSED);
  expect(await clickBoth([edit("e1", at("other.txt")), edit("e2")]), "两处不同文件，框停在卡上那处").toEqual(REFUSED);
});

it("第 6 条：同一个文件两处在等不按；前一处在终端批完、只剩后一处，重新列出来也不按", async () => {
  const ask = observe({ rows: [edit("e1"), edit("e2")], screens: [RECORDED, RUNNING] });
  expect(await press(ask, await listCard(ask)), "两处在等").toEqual(NOTHING_PRESSED);
  ask.record(returned("e1"));
  ask.waitAgain("2026-12-23T09:17:00.000Z");
  expect(await press(ask, await listCard(ask)), "只剩后一处").toEqual(NOTHING_PRESSED);
});

// ---- 第 8 条：读文件这类卡，框第一行得是自己的标题 ----

const READ_PATH = "/var/tmp/quilt-sample/list.txt";
const READ_ROW = ` Read(${READ_PATH})`;
const read = calls("r1", "Read", { file_path: READ_PATH });
const DASH = COMMAND_BOX.split("\n").find((line) => line.startsWith("╌")) ?? "";
/** 实录命令框里从标题到下面那条虚线的几行。 */
const COMMAND_ROWS = ` Bash command\n Create demo.txt and list directory contents\n\n${DASH}\n touch demo.txt && ls\n${DASH}\n`;
const CONFIRM = "\n Do you want to proceed?";

/** 实录的框，标题到确认句之间换成 `rows`。 */
function boxOf(rows: string): string {
  if (!COMMAND_BOX.includes(`${COMMAND_ROWS}${CONFIRM}`)) throw new Error("前提不成立：录的命令框不是预想的样子");
  return COMMAND_BOX.replace(COMMAND_ROWS, () => rows);
}

/** 框太高、顶上滚出画面：标题和上边线都看不到了，画面从 `rows` 开始。 */
function scrolledTo(rows: string): string {
  return `${rows}${COMMAND_BOX.slice(COMMAND_BOX.indexOf(CONFIRM))}`;
}

const titled = (title: string): string => `${title}\n\n${READ_ROW}\n`;
const framed = (title: string): string => `${title}\n\n${DASH}\n${READ_ROW}\n${DASH}\n`;

it("第 8 条：改动——读文件的框第一行是自己的标题，照常按（虚线画法、旧画法）（现在就是绿的，守底线）", async () => {
  expect(await click([read], boxOf(framed(" Read file"))), "虚线画法").toEqual(ALLOWED);
  expect(await click([read], boxOf(titled(" Read file"))), "旧画法").toEqual(ALLOWED);
});

it("第 8 条：改动——旧画法（没有虚线）看不到标题，或第一行是别的标题，不按", async () => {
  expect(await clickBoth([read], scrolledTo(`${READ_ROW}\n`)), "标题滚出去了，第一行是调用那行").toEqual(REFUSED);
  expect(await clickBoth([read], scrolledTo(`   ${READ_PATH}\n Read\n`)), "第一行是路径").toEqual(REFUSED);
  expect(await clickBoth([read], boxOf(titled(" Fetch"))), "别的工具的标题").toEqual(REFUSED);
});

it("第 8 条：改动——虚线画法看不到标题、第一行是调用那行，不按", async () => {
  expect(await clickBoth([read], scrolledTo(`${READ_ROW}\n${DASH}\n list\n${DASH}\n`))).toEqual(REFUSED);
});

it("第 8 条：改动——读文件的卡对着命令框、改文件框、别的工具的虚线框，不按（现在就是绿的，守底线）", async () => {
  expect(await clickBoth([read], boxOf(framed(" Bash command"))), "命令框").toEqual(REFUSED);
  expect(await clickBoth([read], boxOf(framed(" Edit file"))), "改文件框").toEqual(REFUSED);
  expect(await clickBoth([read], boxOf(framed(" Fetch"))), "别的工具的框").toEqual(REFUSED);
});

// ---- 第 9 条：命令拿不全 ----

it("第 9 条：改动——命令长过卡装得下的，框里是开头一样的另一条，不按（现在就是绿的，守底线）", async () => {
  const head = `bash scripts/collect.sh ${"a".repeat(475)}`;
  const long = calls("b1", "Bash", { command: `${head} ${"b".repeat(8000)}`, description: "Collect the samples" });
  const wrapped = `${head} && rm -rf ./demo`.match(/.{1,115}/gu) ?? [];
  const shown = `${wrapped.map((row) => ` │ ${row}`).join("\n")}\n${DASH}\n`;
  const whole = boxOf(` Bash command\n Collect the samples\n\n${DASH}\n${shown}`);
  expect(await clickBoth([long], whole), "整张框都在").toEqual(REFUSED);
  expect(await clickBoth([long], scrolledTo(shown)), "标题滚出去了，第一行就是命令").toEqual(REFUSED);
});
