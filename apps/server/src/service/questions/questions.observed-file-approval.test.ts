import { afterEach, expect, it, vi } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls, CWD, HOME, observeFileApproval, reportedAsMessage, reportedWhileBusy, returned, startedInBackground, terminalIn,
  withoutDirectory, writtenIn, type FileAsk, type FileAskSetup, type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

// 手起的 Claude 停在改文件的批准框上。标准见 #1767 第 6–9 条：分得清是哪一处就照常能按，分不清一个键都不按。
// 画面以真 Claude Code 2.1.356 录的 approval-edit.txt（框上写 notes.txt）和 approval-edit-far.txt 做底；
// 代码改过的画面，测试名里写明「改动」。对话记录经真的读取服务读出来。

const RECORDED = claudeScreen("approval-edit");
const RECORDED_FAR = claudeScreen("approval-edit-far");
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

// ---- 只有一处在等：照常按下去 ----

it("第 7 条：只有一处 Edit 在等（录的画面原样，仓库在家目录下），点「允许」按下「Yes」", async () => {
  expect(await click([edit("e1")])).toEqual(ALLOWED);
});

it("第 7 条：只有一处在等，点「拒绝」按下「No」", async () => {
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  expect(await press(ask, await listCard(ask), "deny"))
    .toEqual({ reply: "ok", keys: ["down", "down", "enter"], taken: [{ stop: 2, ticked: [] }] });
});

it("第 7、8 条：离得远的文件（录的画面，框上是一长串 ../），按终端当前目录换出来跟卡上一样，照常按", async () => {
  const rows = writtenIn("/srv/work/demo-repo", edit("e1", FAR_CARD));
  expect(await click(rows, RECORDED_FAR, { terminal: terminalIn("/srv/work/demo-repo") })).toEqual(ALLOWED);
});

it("第 7、8 条：改动——子目录里的、旁边目录里的、不在家目录下的仓库里的文件，各自照常按", async () => {
  expect(await click([edit("e1", at("src/notes.txt"))], fileBox({ path: "src/notes.txt" })), "子目录").toEqual(ALLOWED);
  const outside = `${HOME}/outside/notes.txt`;
  expect(await click([edit("e1", outside)], fileBox({ path: "../outside/notes.txt" })), "旁边目录").toEqual(ALLOWED);
  const srv = { terminal: terminalIn("/srv/demo-repo") };
  const inSrv = writtenIn("/srv/demo-repo", edit("e1", "/srv/demo-repo/notes.txt"));
  expect(await click(inSrv, RECORDED, srv), "不在家目录下").toEqual(ALLOWED);
});

it("第 8 条：改动——终端起在别处、Claude 进程在仓库里，按进程当前目录换路径，照常按", async () => {
  expect(await click([edit("e1")], RECORDED, { terminal: terminalIn(HOME, CWD) })).toEqual(ALLOWED);
});

it("第 7 条：改动——只有一处的 MultiEdit、新建 Write、覆盖 Write、NotebookEdit，各自照常按", async () => {
  expect(await click([multiEdit("m1")]), "MultiEdit").toEqual(ALLOWED);
  const created = fileBox({ path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?" });
  expect(await click([write("w1")], created), "新建").toEqual(ALLOWED);
  const overwritten = fileBox({ path: "notes.txt", title: "Overwrite file", question: "Do you want to overwrite notes.txt?" });
  expect(await click([write("w1")], overwritten), "覆盖").toEqual(ALLOWED);
  expect(await click([notebook("n1")], fileBox({ path: "analysis.ipynb", title: "Edit notebook" })), "NotebookEdit").toEqual(ALLOWED);
});

it("第 7 条：改动——只有一处、写的内容很长（记录页里被截短），照常按", async () => {
  const long = write("w1", at("notes.txt"), "charlie = 3\n".repeat(800));
  const created = fileBox({ path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?" });
  expect(await click([long], created)).toEqual(ALLOWED);
});

it("第 7 条：同一个文件早先改过、已经有结果，旁边还有读它和跑命令的在等——只算一处改动，照常按", async () => {
  const rows = [
    edit("e0"), returned("e0"),
    calls("b1", "Bash", { command: "sleep 30", description: "Wait" }),
    calls("r1", "Read", { file_path: at("notes.txt") }),
    edit("e1"),
  ];
  expect(await click(rows)).toEqual(ALLOWED);
});

it("第 7 条：前面做过很多步（超过一页记录），现在只有一处在等，照常按", async () => {
  const history = [...Array(30).keys()].flatMap((n) => [
    calls(`b${String(n)}`, "Bash", { command: `echo ${String(n)}`, description: "Print" }), returned(`b${String(n)}`),
  ]);
  expect(await click([...history, edit("e1")])).toEqual(ALLOWED);
});

it("第 7 条：改动——两处改的是不同文件（同名不同目录的也算不同），框停在哪张卡上就按哪张", async () => {
  expect(await click([edit("e1", at("other.txt")), edit("e2")]), "不同文件").toEqual(ALLOWED);
  expect(await click([edit("e1"), edit("e2", at("sub/notes.txt"))], fileBox({ path: "sub/notes.txt" })), "同名不同目录").toEqual(ALLOWED);
});

it("第 3、7 条：两处改不同文件，框停在前一个文件、卡是后一个，一个键都不按（现在就是绿的，守底线）", async () => {
  expect(await clickBoth([edit("e1"), edit("e2", at("other.txt"))])).toEqual(REFUSED);
});

it("第 7、9 条：同一个文件两处在等时不按；前一处在终端批完、只剩后一处，重新列出来就能按", async () => {
  const ask = observe({ rows: [edit("e1"), edit("e2")], screens: [RECORDED, RUNNING] });
  expect(await press(ask, await listCard(ask)), "两处在等").toEqual(NOTHING_PRESSED);
  ask.record(returned("e1"));
  ask.terminal.show(RECORDED, RUNNING);
  ask.waitAgain("2026-12-23T09:17:00.000Z");
  expect(await press(ask, await listCard(ask)), "只剩后一处").toEqual(ALLOWED);
});

it("第 9 条：列卡时两处在等，点的那一刻前一处已经有结果了（后台还没收到新状态），按点的时候读到的记录算，照常按", async () => {
  const ask = observe({ rows: [edit("e1"), edit("e2")], screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.record(returned("e1"));
  expect(await press(ask, id)).toEqual(ALLOWED);
});

// ---- 子代理 ----

it("第 7、8 条：子代理都收工了（当场返回的、后台做完随消息报回的、忙时排队报回的、失败的），照常按", async () => {
  const task = calls("t1", "Task", { description: "Check the docs", subagent_type: "general-purpose", prompt: "Check." });
  expect(await click([task, returned("t1"), edit("e1")]), "当场返回").toEqual(ALLOWED);
  const started = startedInBackground("a1", "helper1");
  expect(await click([...started, reportedAsMessage("a1", "helper1"), edit("e1")]), "随消息报回").toEqual(ALLOWED);
  expect(await click([...started, ...reportedWhileBusy("a1", "helper1"), edit("e1")]), "忙时排队报回").toEqual(ALLOWED);
  expect(await click([...started, reportedAsMessage("a1", "helper1", "failed"), edit("e1")]), "失败也是收工").toEqual(ALLOWED);
});

it("第 8 条：前台子代理还没返回（Agent 或 Task），一个键都不按（现在就是绿的，守底线）", async () => {
  for (const name of ["Agent", "Task"]) {
    const helper = calls("a1", name, { description: "Check the docs", subagent_type: "general-purpose", prompt: "Check." });
    expect(await clickBoth([helper, edit("e1")]), name).toEqual(REFUSED);
  }
});

it("第 8 条：后台子代理发起了、还没报收工（返回过「已启动」不算收工），一个键都不按（现在就是绿的，守底线）", async () => {
  expect(await clickBoth([...startedInBackground("a1", "helper1"), edit("e1")]), "一个没收工").toEqual(REFUSED);
  const two = [...startedInBackground("a1", "helper1"), ...startedInBackground("a2", "helper2")];
  expect(await clickBoth([...two, reportedAsMessage("a1", "helper1"), edit("e1")]), "两个只收了一个").toEqual(REFUSED);
});

it("第 8 条：很久以前发起（早过了一页记录）的后台子代理还没收工，一个键都不按（现在就是绿的，守底线）", async () => {
  const history = [...Array(30).keys()].flatMap((n) => [
    calls(`b${String(n)}`, "Bash", { command: `echo ${String(n)}`, description: "Print" }), returned(`b${String(n)}`),
  ]);
  expect(await clickBoth([...startedInBackground("a1", "helper1"), ...history, edit("e1")])).toEqual(REFUSED);
});

it("第 8、9 条：列卡以后、点之前起了个后台子代理，按点的时候读到的记录算，一个键都不按（现在就是绿的，守底线）", async () => {
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.record(...startedInBackground("a1", "helper1"));
  expect(await press(ask, id)).toEqual(NOTHING_PRESSED);
});

// ---- 同一个文件两处以上 ----

it("第 6 条：同一个文件两处以上在等，Edit、MultiEdit、Write、NotebookEdit 混着都算，一个键都不按（现在就是绿的，守底线）", async () => {
  const created = fileBox({ path: "notes.txt", title: "Create file", question: "Do you want to create notes.txt?" });
  const notebookBox = fileBox({ path: "analysis.ipynb", title: "Edit notebook" });
  for (const [which, rows, screen] of [
    ["Edit + Edit", [edit("e1"), edit("e2")], RECORDED],
    ["Edit + MultiEdit", [edit("e1"), multiEdit("m2")], RECORDED],
    ["MultiEdit + Write", [multiEdit("m1"), write("w2")], RECORDED],
    ["Write + Edit", [write("w1"), edit("e2")], created],
    ["NotebookEdit + NotebookEdit", [notebook("n1"), notebook("n2")], notebookBox],
    ["NotebookEdit + Edit", [notebook("n1"), edit("e2", at("analysis.ipynb"))], notebookBox],
    ["隔着别的文件的三处", [edit("e1"), edit("e2", at("other.txt")), edit("e3")], RECORDED],
  ] as const) {
    expect(await clickBoth(rows, screen), which).toEqual(REFUSED);
  }
});

it("第 6、8 条：前一处的内容很长（记录页里被截短），同一个文件还是两处，一个键都不按（现在就是绿的，守底线）", async () => {
  const long = write("w1", at("notes.txt"), "charlie = 3\n".repeat(800));
  expect(await clickBoth([long, edit("e2")])).toEqual(REFUSED);
});

it("第 6、8 条：一次发起二十几处，同一个文件的两处隔得超过一页记录，一个键都不按（现在就是绿的，守底线）", async () => {
  const between = [...Array(25).keys()].map((n) => edit(`x${String(n)}`, at(`part-${String(n)}.txt`)));
  expect(await clickBoth([edit("e1"), ...between, edit("e2")])).toEqual(REFUSED);
});

it("第 6、9 条：列卡时只有一处，点之前同一个文件又来了一处：旧卡不按，重新列出来也不按（现在就是绿的，守底线）", async () => {
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  const first = await listCard(ask);
  ask.record(edit("e2"));
  expect((await press(ask, first)).keys, "旧卡").toEqual([]);
  expect(await press(ask, await listCard(ask)), "重新列出").toEqual(NOTHING_PRESSED);
});

// ---- 路径对不上、拿不到目录、读不出记录 ----

it("第 8 条：改动——框上的路径换成整条后跟卡上不是一模一样（只有一部分对得上也算不上），一个键都不按（现在就是绿的，守底线）", async () => {
  for (const [which, cardPath, shown] of [
    ["框上差一个字", at("notes.txt"), "note.txt"],
    ["卡上多一截", at("notes.txt.bak"), "notes.txt"],
    ["框上多一截", at("notes.txt"), "notes.txt.bak"],
    ["只有文件名相同，目录不同", `${HOME}/other-repo/notes.txt`, "notes.txt"],
    ["卡在子目录，框在上一层", at("sub/notes.txt"), "notes.txt"],
    ["框在子目录，卡在上一层", at("notes.txt"), "sub/notes.txt"],
    ["框指旁边目录，卡是仓库里同名那个", at("outside/notes.txt"), "../outside/notes.txt"],
    ["框上的路径被省略过", at("docs/notes.txt"), "…/notes.txt"],
  ] as const) {
    expect(await clickBoth([edit("e1", cardPath)], fileBox({ path: shown })), which).toEqual(REFUSED);
  }
});

it("第 8 条：终端当前目录不是改文件时那个（换出来对不上），一个键都不按（现在就是绿的，守底线）", async () => {
  expect(await clickBoth([edit("e1")], RECORDED, { terminal: terminalIn(`${HOME}/other-repo`) })).toEqual(REFUSED);
});

it("第 8 条：拿不到终端当前目录（herdr 没给，或点的时候终端信息没了），一个键都不按（现在就是绿的，守底线）", async () => {
  expect(await clickBoth([edit("e1")], RECORDED, { terminal: terminalIn("", null) }), "目录是空的").toEqual(REFUSED);
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.setTerminal(null);
  expect(await press(ask, id), "终端信息没了").toEqual(NOTHING_PRESSED);
});

it("第 8、9 条：点的那一刻记录读不出来，数不清几处在等，一个键都不按（现在就是绿的，守底线）", async () => {
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.failRecords();
  expect(await press(ask, id)).toEqual(NOTHING_PRESSED);
});

it("第 8、9 条：点的那一刻读记录一直不回来，到时限也不按（现在就是绿的，守底线）", async () => {
  const ask = observe({ rows: [edit("e1")], screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.hangRecords();
  vi.useFakeTimers();
  try {
    const reply = press(ask, id);
    await vi.runAllTimersAsync();
    expect(await reply).toEqual(NOTHING_PRESSED);
  } finally {
    vi.useRealTimers();
  }
});

// ---- 记录里的当前目录 ----

it("第 8 条：记录里的当前目录跟终端进程目录不一致，哪怕从两边换出来都是卡上那个文件，也不按", async () => {
  const far = writtenIn("/srv/play/demo-repo", edit("e1", FAR_CARD));
  expect(await clickBoth(far, RECORDED_FAR, { terminal: terminalIn("/srv/work/demo-repo") }), "离得远").toEqual(REFUSED);
  const rows = [edit("e1", `${HOME}/outside/notes.txt`)];
  const beside = fileBox({ path: "../outside/notes.txt" });
  const second = `${HOME}/second-repo`;
  expect(await clickBoth(rows, beside, { terminal: terminalIn(second) }), "旁边的仓库").toEqual(REFUSED);
  const startedThere = { terminal: terminalIn(CWD, second) };
  expect(await clickBoth(rows, beside, startedThere), "记录只跟终端起的目录一样、跟进程的不一样").toEqual(REFUSED);
});

it("第 8 条：框上的路径按记录里最近一条的当前目录换，跟终端进程目录对不上（换了仓库、进了子目录），不按", async () => {
  expect(await clickBoth(writtenIn(`${HOME}/other-repo`, edit("e1"))), "别的仓库").toEqual(REFUSED);
  const earlier = [calls("b1", "Bash", { command: "cd src", description: "Enter src" }), returned("b1")];
  const moved = [...earlier, ...writtenIn(at("src"), edit("e1"))];
  expect(await clickBoth(moved), "前面在仓库里，最近一条在子目录").toEqual(REFUSED);
});

it("第 8 条：记录里早先在别的目录、最近一条回到终端进程目录，照常按（现在就是绿的，守「认最近一条」）", async () => {
  const before = writtenIn(at("src"), calls("b1", "Bash", { command: "cd ..", description: "Leave src" }), returned("b1"));
  expect(await click([...before, edit("e1")])).toEqual(ALLOWED);
});

it("第 8、9 条：列卡以后记录里最近一条的当前目录换了，按点的时候读到的算，不按", async () => {
  const waiting = [calls("r1", "Read", { file_path: at("other.txt") }), edit("e1")];
  const ask = observe({ rows: waiting, screens: [RECORDED, RUNNING] });
  const id = await listCard(ask);
  ask.record(...writtenIn(at("src"), returned("r1")));
  expect(await press(ask, id)).toEqual(NOTHING_PRESSED);
});

it("第 8 条：记录里拿不到当前目录（没有这一项，或是空的），不按", async () => {
  expect(await clickBoth(withoutDirectory(edit("e1"))), "没有这一项").toEqual(REFUSED);
  expect(await clickBoth(writtenIn("", edit("e1"))), "是空的").toEqual(REFUSED);
  const far = withoutDirectory(edit("e1", FAR_CARD));
  expect(await clickBoth(far, RECORDED_FAR, { terminal: terminalIn("/srv/work/demo-repo") }), "离得远的也一样").toEqual(REFUSED);
});
