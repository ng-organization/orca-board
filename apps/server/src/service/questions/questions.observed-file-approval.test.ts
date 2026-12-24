import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls, CWD, observeFileApproval, returned, terminalIn, type FileAsk, type FileAskSetup, type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

// 手起的 Claude 停在批准框上，看板该不该按：改文件框按 ADR 0043 放开单处可核对的 Edit / Write；
// 屏上或记录里有同一文件第二处改动、MultiEdit、NotebookEdit、超 8000 字等照旧不按。
// 画面以真 Claude Code 2.1.356 录的 claude-screens/approval*.txt 做底；代码改过的画面，测试名里写明「改动」。

const RECORDED = claudeScreen("approval-edit");
const RECORDED_ONE_NOTES = RECORDED.replace("● Update(notes.txt)\n\n", "");
const RECORDED_FAR = claudeScreen("approval-edit-far");
const RECORDED_SINGLE = claudeScreen("approval-edit-single");
const COMMAND_BOX = claudeScreen("approval");
const RUNNING = "● Update(notes.txt)\n\n✻ Running… (esc to interrupt)";

interface BoxChange {
  readonly path: string;
  readonly title?: string;
  readonly question?: string;
  readonly base?: string;
  readonly bodyFrom?: string;
  readonly bodyTo?: string;
}

/** 录的那张框，换掉框标题、框上的路径、确认句，以及需要时换框体内容。 */
function fileBox({ path, title = "Edit file", question, base = RECORDED_ONE_NOTES, bodyFrom, bodyTo }: BoxChange): string {
  const name = path.split("/").at(-1) ?? path;
  const swaps: Array<readonly [string, string]> = [
    ["\n Edit file\n", `\n ${title}\n`],
    ["\n notes.txt\n", `\n ${path}\n`],
    [" Do you want to make this edit to notes.txt?", ` ${question ?? `Do you want to make this edit to ${name}?`}`],
  ];
  if (bodyFrom !== undefined && bodyTo !== undefined) swaps.push([bodyFrom, bodyTo]);
  return swaps.reduce((screen, [from, to]) => {
    if (!screen.includes(from)) throw new Error(`前提不成立：录的框里没有 ${from}`);
    return screen.replace(from, () => to);
  }, base);
}

const at = (path: string): string => `${CWD}/${path}`;
const NOTES = at("notes.txt");
const INVENTORY = at("inventory.txt");
const FAR_CARD = "/var/tmp/quilt-sample/list.txt";
const change = { old_string: "alpha = 1", new_string: "alpha = 10" };
const edit = (id: string, path: string = NOTES): Row => calls(id, "Edit", { file_path: path, ...change });
const multiEdit = (id: string, path: string = NOTES): Row => calls(id, "MultiEdit", { file_path: path, edits: [change] });
const write = (id: string, path: string = NOTES, content = "alpha = 10\n"): Row => calls(id, "Write", { file_path: path, content });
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

/** 无论卡是只读还是可点，硬交一次决定并看有没有按键。 */
async function forcePress(rows: readonly Row[], screen: string, decision: "allow" | "deny", setup: Partial<FileAskSetup> = {}) {
  const ask = observe({ rows, screens: [screen, RUNNING], ...setup });
  const card = await ask.list();
  if (card === null) throw new Error("前提不成立：看板没有列出这张卡");
  const res = await ask.answer(card.id, { kind: "approval", decision });
  return { answerable: card.answerableOnBoard, ok: res.ok, keys: ask.terminal.keys(), taken: ask.terminal.taken() };
}

const ALLOWED = { reply: "ok", keys: ["enter"], taken: [{ stop: 0, ticked: [] }] };
const DENIED = { reply: "ok", keys: ["down", "down", "enter"], taken: [{ stop: 2, ticked: [] }] };
const NOT_CLICKABLE = { answerable: false, ok: false, keys: [], taken: [] };
const NOTHING_PRESSED = { reply: "OBSERVED_SCREEN_MISMATCH", keys: [], taken: [] };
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

// ---- 第 6 条：按 ADR 0043 放开单处改文件框，多处或认不准的照旧不按 ----

it("第 6 条：实录单处 Edit 框（approval-edit-single）放开可点；实录屏上有两行 Update(notes.txt)（approval-edit）照旧只读不按", async () => {
  expect(
    await clickBoth([edit("e1", INVENTORY)], RECORDED_SINGLE, { statusText: `approve Update: ${INVENTORY}` }),
    "approval-edit-single.txt",
  ).toEqual([ALLOWED, DENIED]);

  for (const decision of ["allow", "deny"] as const) {
    expect(
      await forcePress([edit("e1", NOTES)], RECORDED, decision, { statusText: `approve Update: ${NOTES}` }),
      `approval-edit.txt (${decision})`,
    ).toEqual(NOT_CLICKABLE);
  }
});

it("第 6 条：实录离得远的文件（框上是一长串 ../），只有一处在等时放开可点", async () => {
  const setup = { terminal: terminalIn(CWD), statusText: `approve Update: ${FAR_CARD}` };
  expect(await clickBoth([edit("e1", FAR_CARD)], RECORDED_FAR, setup)).toEqual([ALLOWED, DENIED]);
});

it("第 6 条：改动——单处新建 Write、覆盖 Write 放开可点；MultiEdit、NotebookEdit、超 8000 字的 Write 照旧只读不按", async () => {
  const created = fileBox({
    path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?",
    bodyFrom: " 1 -alpha = 1\n 1 +alpha = 10", bodyTo: " 1  alpha = 10",
  });
  const overwritten = fileBox({ path: "notes.txt", title: "Overwrite file", question: "Do you want to overwrite notes.txt?" });
  const writeStatus = { statusText: `approve Write: ${NOTES}` };
  expect(await clickBoth([write("w1")], created, writeStatus), "新建 Write").toEqual([ALLOWED, DENIED]);
  expect(await clickBoth([write("w1")], overwritten, writeStatus), "覆盖 Write").toEqual([ALLOWED, DENIED]);

  const longLines = [...Array(220).keys()].map((i) => ` ${String(i + 1)}  ${"charlie = 3; ".repeat(3).trim()}`).join("\n");
  const tooLongWrite = fileBox({
    path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?",
    bodyFrom: " 1 -alpha = 1\n 1 +alpha = 10", bodyTo: longLines,
  });
  for (const [which, rows, screen, statusText] of [
    ["MultiEdit", [multiEdit("m1")], RECORDED, "Claude needs your permission"],
    ["NotebookEdit", [notebook("n1")], fileBox({ path: "analysis.ipynb", title: "Edit notebook" }), `approve Update: ${at("analysis.ipynb")}`],
    ["内容超 8000 字的 Write", [write("w1", NOTES, "charlie = 3\n".repeat(800))], tooLongWrite, `approve Write: ${NOTES}`],
  ] as const) {
    for (const decision of ["allow", "deny"] as const) {
      expect(await forcePress(rows, screen, decision, { statusText }), `${which} (${decision})`).toEqual(NOT_CLICKABLE);
    }
  }
});

it("第 6 条：旁边的调用是早先改完的、读和普通跑命令的、改别的文件的，单处 Edit 放开可点", async () => {
  const around = [
    edit("e0", INVENTORY), returned("e0"),
    calls("b1", "Bash", { command: "sleep 30", description: "Wait" }),
    calls("r1", "Read", { file_path: INVENTORY }),
    edit("e1", INVENTORY),
  ];
  const invStatus = { statusText: `approve Update: ${INVENTORY}` };
  expect(await clickBoth(around, RECORDED_SINGLE, invStatus), "早先改完的和读、跑普通命令的").toEqual([ALLOWED, DENIED]);
  expect(
    await clickBoth([edit("e1", at("other.txt")), edit("e2", INVENTORY)], RECORDED_SINGLE, invStatus),
    "两处不同文件，框停在卡上那处",
  ).toEqual([ALLOWED, DENIED]);
});

it("第 6 条：记录里同一文件两处在等时不给点也不按键；前一处在终端批完只剩后一处，重新列出来能点能按", async () => {
  const ask = observe({
    rows: [edit("e1", INVENTORY), edit("e2", INVENTORY)],
    screens: [RECORDED_SINGLE, RUNNING],
    statusText: `approve Update: ${INVENTORY}`,
  });
  const first = await ask.list();
  expect(first?.answerableOnBoard, "两处在等时只读").toBe(false);
  expect((await ask.answer(first?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(ask.terminal.keys(), "两处在等时一个键都不按").toEqual([]);

  ask.record(returned("e1"));
  ask.waitAgain("2026-12-23T09:17:00.000Z");
  expect(await press(ask, await listCard(ask)), "只剩后一处时放开可按").toEqual(ALLOWED);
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

it("第 9 条：改动——命令长过卡装得下的、不从记录造 Bash 卡：框里是开头一样的另一条时卡不能点，硬交也一个键都不按", async () => {
  const okBash = calls("b0", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" });
  expect(await click([okBash], COMMAND_BOX, { statusText: "approve Bash: touch demo.txt && ls" }), "对照：可认出的命令框能按").toEqual(ALLOWED);

  const head = `bash scripts/collect.sh ${"a".repeat(475)}`;
  const long = calls("b1", "Bash", { command: `${head} ${"b".repeat(8000)}`, description: "Collect the samples" });
  const wrapped = `${head} && rm -rf ./demo`.match(/.{1,115}/gu) ?? [];
  const shown = `${wrapped.map((row) => ` │ ${row}`).join("\n")}\n${DASH}\n`;
  const whole = boxOf(` Bash command\n Collect the samples\n\n${DASH}\n${shown}`);
  for (const decision of ["allow", "deny"] as const) {
    expect(await forcePress([long], whole, decision, { statusText: "permission prompt" }), `整张框都在 (${decision})`).toEqual(NOT_CLICKABLE);
    expect(await forcePress([long], scrolledTo(shown), decision, { statusText: "permission prompt" }), `标题滚出去了 (${decision})`).toEqual(NOT_CLICKABLE);
  }
});
