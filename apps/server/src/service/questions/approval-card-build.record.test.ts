import { afterEach, expect, it, vi } from "vitest";
import { resolveAgentWorkingDir } from "../agent-working-dir.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls,
  CWD,
  observeFileApproval,
  returned,
  terminalIn,
  type FileAsk,
  type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

const SHELL_CWD = "/home/dev";
const RUNNING = "✻ Running… (esc to interrupt)";
const BASH_STATUS = "approve Bash: touch demo.txt && ls";
const INVENTORY = `${CWD}/inventory.txt`;
const OTHER_FILE = `${CWD}/other.txt`;
const CRLF_FILE = `${CWD}/crlf.txt`;
const EDIT_STATUS = `approve Update: ${INVENTORY}`;
const WRITE_STATUS = `approve Write: ${CRLF_FILE}`;
const INITIAL_MS = Date.parse("2026-12-23T09:16:12.000Z");
const DASH_200 = "╌".repeat(200);
const WRITE_SCREEN = claudeScreen("approval-overwrite-eol").replace(
  `${DASH_200}\n${DASH_200}`,
  () => `${DASH_200}\n 1 -uno\n 1 +dos\n${DASH_200}`,
);

const opened: FileAsk[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

const editCall = (id: string, filePath: string = INVENTORY): Row =>
  calls(id, "Edit", { file_path: filePath, old_string: "count: 4", new_string: "count: 7" });
const bashCall = (id: string, command: string): Row =>
  calls(id, "Bash", { command, description: "Run shell command" });

async function answerAllowWithinTimeout(ask: FileAsk, cardId: string) {
  vi.useFakeTimers();
  try {
    const pending = ask.answer(cardId, { kind: "approval", decision: "allow" });
    await vi.advanceTimersByTimeAsync(2_500);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

it("对话记录否决：记录里还没有这次调用能点；另有同一文件改动或 sed -i 在等时不能点也不按键", async () => {
  const editScreen = claudeScreen("approval-edit-single");

  for (const okRows of [[], [editCall("e1", INVENTORY), editCall("e2", OTHER_FILE)]] as const) {
    const okAsk = observeFileApproval({ rows: okRows, screens: [editScreen, RUNNING], statusText: EDIT_STATUS });
    opened.push(okAsk);
    const okCard = await okAsk.list();
    expect(okCard?.answerableOnBoard).toBe(true);
    expect(await okAsk.answer(okCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
      ok: true,
    });
    expect(okAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  }

  for (const vetoRows of [
    [editCall("e1", INVENTORY), editCall("e2", INVENTORY)],
    [editCall("e1", INVENTORY), bashCall("b1", "sed -i 's/4/9/g' inventory.txt")],
    [bashCall("b1", "sed -i.bak 's/rope/wire/' notes.txt")],
  ] as const) {
    const vetoAsk = observeFileApproval({ rows: vetoRows, screens: [editScreen, RUNNING], statusText: EDIT_STATUS });
    opened.push(vetoAsk);
    const vetoCard = await vetoAsk.list();
    expect(vetoCard?.answerableOnBoard).toBe(false);
    expect((await vetoAsk.answer(vetoCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect((await vetoAsk.answer(vetoCard?.id ?? "q:obs_missing", { kind: "approval", decision: "deny" })).ok).toBe(false);
    expect(vetoAsk.terminal.keys()).toEqual([]);
  }
});

it("对话记录后来补写了：不多出一张卡；框认不出时不退回记录去按", async () => {
  const ask = observeFileApproval({ rows: [], screens: [claudeScreen("approval"), RUNNING], statusText: BASH_STATUS });
  opened.push(ask);
  const firstList = await ask.listAll();
  expect(firstList).toHaveLength(1);
  const firstCard = firstList[0];
  expect(firstCard?.answerableOnBoard).toBe(true);

  ask.record(calls("b1", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" }));
  const secondList = await ask.listAll();
  expect(secondList).toHaveLength(1);
  expect(secondList[0]).toMatchObject({ id: firstCard?.id, answerableOnBoard: true });
  expect(await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  const fallbackAsk = observeFileApproval({
    rows: [calls("b1", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" })],
    screens: [claudeScreen("approval-scrolled")],
    statusText: BASH_STATUS,
  });
  opened.push(fallbackAsk);
  const fallbackList = await fallbackAsk.listAll();
  expect(fallbackList).toHaveLength(1);
  expect(fallbackList[0]?.answerableOnBoard).toBe(false);
  expect((await fallbackAsk.answer(fallbackList[0]?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(
    false,
  );
  expect(fallbackAsk.terminal.keys()).toEqual([]);
});

it("卡号不许串用：非三种工具记录卡切到 Bash 框或 status_ms 没变换成另一个框都换编号，旧编号一个键都不按", async () => {
  for (const nextMs of [INITIAL_MS + 1_000, INITIAL_MS] as const) {
    const ask = observeFileApproval({
      rows: [calls("r1", "Read", { file_path: `${CWD}/README.md` })],
      screens: [claudeScreen("typed-draft"), RUNNING],
      statusText: "Claude needs your permission",
      statusMs: INITIAL_MS,
    });
    opened.push(ask);
    const readCard = await ask.list();
    expect(readCard).toMatchObject({ kind: "approval", answerableOnBoard: true, approval: { toolName: "Read" } });

    ask.terminal.show(claudeScreen("approval"), RUNNING);
    ask.setPromptStatus({ statusText: BASH_STATUS, statusMs: nextMs });
    const bashCard = await ask.list();
    expect(bashCard).toMatchObject({ kind: "approval", answerableOnBoard: true });
    expect(bashCard?.id).not.toBe(readCard?.id);

    expect((await ask.answer(readCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect(ask.terminal.keys()).toEqual([]);
    expect(await ask.answer(bashCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
    expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  }

  for (const [nextScreen, nextStatus] of [
    [claudeScreen("approval-edit-single"), EDIT_STATUS],
    [claudeScreen("approval").replaceAll("touch demo.txt && ls", "touch demo.tmp && ls"), "approve Bash: touch demo.tmp && ls"],
  ] as const) {
    const ask = observeFileApproval({
      rows: [], screens: [claudeScreen("approval"), RUNNING], statusText: BASH_STATUS, statusMs: INITIAL_MS,
    });
    opened.push(ask);
    const first = await ask.list();
    expect(first?.answerableOnBoard).toBe(true);

    ask.terminal.show(nextScreen, RUNNING);
    ask.setPromptStatus({ statusText: nextStatus });
    const second = await ask.list();
    expect(second?.answerableOnBoard).toBe(true);
    expect(second?.id).not.toBe(first?.id);
    expect((await ask.answer(first?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect(ask.terminal.keys()).toEqual([]);
    expect(await ask.answer(second?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
  }
});

it.each([
  { label: "Bash", row: calls("c1", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" }) },
  { label: "Edit", row: editCall("c2") },
  { label: "Write", row: calls("c3", "Write", { file_path: CRLF_FILE, content: "uno\ndos\n" }) },
  { label: "MultiEdit", row: calls("c4", "MultiEdit", { file_path: INVENTORY, edits: [{ old_string: "4", new_string: "7" }] }) },
  { label: "NotebookEdit", row: calls("c5", "NotebookEdit", { notebook_path: `${CWD}/note.ipynb`, new_source: "x = 1" }) },
])("不许退回记录：waitingKind 不是 approval、记录留有在跑的 $label 且画面认不出问题卡时，不出可点卡也不按键", async ({ row }) => {
  for (const screen of [claudeScreen("typed-draft"), claudeScreen("approval")] as const) {
    const ask = observeFileApproval({
      rows: [row], screens: [screen, RUNNING], waitingKind: "answer", statusText: "answer: Which branch?",
    });
    opened.push(ask);
    const listed = await ask.listAll();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.answerableOnBoard).toBe(false);
    for (const decision of ["allow", "deny"] as const) {
      expect((await ask.answer(listed[0]?.id ?? "q:obs_missing", { kind: "approval", decision })).ok).toBe(false);
    }
    expect(ask.terminal.keys()).toEqual([]);
  }
});

const FILE_BOXES = [
  { label: "Edit", screen: claudeScreen("approval-edit-single"), statusText: EDIT_STATUS },
  { label: "Write", screen: WRITE_SCREEN, statusText: WRITE_STATUS },
] as const;

it("改文件框（Edit、Write）造卡时读记录抛错、失败或落到 terminal_fallback 出只读卡；Bash 与空记录不受影响", async () => {
  const finishedRead = [calls("r0", "Read", { file_path: `${CWD}/README.md` }), returned("r0")];
  for (const { screen, statusText } of FILE_BOXES) {
    for (const okRows of [[], finishedRead] as const) {
      const okAsk = observeFileApproval({ rows: okRows, screens: [screen, RUNNING], statusText });
      opened.push(okAsk);
      const okCard = await okAsk.list();
      expect(okCard?.answerableOnBoard).toBe(true);
      expect(await okAsk.answer(okCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
    }
    for (const fault of ["throw", "fail", "terminal_fallback"] as const) {
      const badAsk = observeFileApproval({ rows: [], recordFault: fault, screens: [screen, RUNNING], statusText });
      opened.push(badAsk);
      const badCard = await badAsk.list();
      expect(badCard).toMatchObject({ kind: "approval", answerableOnBoard: false });
      expect((await badAsk.answer(badCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
      expect(badAsk.terminal.keys()).toEqual([]);
    }
  }
  for (const fault of ["throw", "fail", "terminal_fallback"] as const) {
    const bashAsk = observeFileApproval({
      rows: [], recordFault: fault, screens: [claudeScreen("approval"), RUNNING], statusText: BASH_STATUS,
    });
    opened.push(bashAsk);
    const bashCard = await bashAsk.list();
    expect(bashCard?.answerableOnBoard).toBe(true);
    expect(await bashAsk.answer(bashCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
    expect(bashAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  }
});

it("改文件框（Edit、Write）点的那一刻读记录抛错、失败或超过 2 秒一个键都不按；Bash 不受影响", async () => {
  for (const { screen, statusText } of FILE_BOXES) {
    for (const fault of ["throw", "fail", "terminal_fallback", "hang"] as const) {
      const ask = observeFileApproval({ rows: [], screens: [screen, RUNNING], statusText });
      opened.push(ask);
      const card = await ask.list();
      expect(card?.answerableOnBoard).toBe(true);
      ask.setRecordFault(fault);
      expect((await answerAllowWithinTimeout(ask, card?.id ?? "q:obs_missing")).ok).toBe(false);
      expect(ask.terminal.keys()).toEqual([]);
    }
  }
  for (const fault of ["throw", "fail", "terminal_fallback", "hang"] as const) {
    const bashAsk = observeFileApproval({ rows: [], screens: [claudeScreen("approval"), RUNNING], statusText: BASH_STATUS });
    opened.push(bashAsk);
    const bashCard = await bashAsk.list();
    expect(bashCard?.answerableOnBoard).toBe(true);
    bashAsk.setRecordFault(fault);
    expect(await answerAllowWithinTimeout(bashAsk, bashCard?.id ?? "q:obs_missing")).toMatchObject({ ok: true });
    expect(bashAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  }
});

it("目录按 resolveAgentWorkingDir 取前台进程：相对路径可点、记录里第二处改动可拦住、两次读状态间前台目录变了不按", async () => {
  const shellTerminal = terminalIn(SHELL_CWD, CWD);
  expect(shellTerminal.cwd).toBe(SHELL_CWD);
  expect(resolveAgentWorkingDir(shellTerminal)).toBe(CWD);
  const editScreen = claudeScreen("approval-edit-single");
  const secondRelEdit = editCall("e2", "inventory.txt");

  const okAsk = observeFileApproval({ rows: [], terminal: shellTerminal, screens: [editScreen, RUNNING], statusText: EDIT_STATUS });
  opened.push(okAsk);
  const okCard = await okAsk.list();
  expect(okCard?.answerableOnBoard).toBe(true);
  expect(await okAsk.answer(okCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
  expect(okAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  const vetoBuild = observeFileApproval({
    rows: [editCall("e1", INVENTORY), secondRelEdit], terminal: shellTerminal, screens: [editScreen, RUNNING], statusText: EDIT_STATUS,
  });
  opened.push(vetoBuild);
  const vetoCard = await vetoBuild.list();
  expect(vetoCard?.answerableOnBoard).toBe(false);
  expect((await vetoBuild.answer(vetoCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(vetoBuild.terminal.keys()).toEqual([]);

  const vetoClick = observeFileApproval({ rows: [], terminal: shellTerminal, screens: [editScreen, RUNNING], statusText: EDIT_STATUS });
  opened.push(vetoClick);
  const beforeLate = await vetoClick.list();
  expect(beforeLate?.answerableOnBoard).toBe(true);
  vetoClick.record(editCall("e1", INVENTORY), secondRelEdit);
  expect((await vetoClick.answer(beforeLate?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(vetoClick.terminal.keys()).toEqual([]);

  for (const [screen, statusText, firstFg, secondFg] of [
    [editScreen, EDIT_STATUS, `${CWD}/moved`, CWD],
    [claudeScreen("approval"), BASH_STATUS, CWD, `${CWD}/moved`],
  ] as const) {
    let clicking = false;
    let reads = 0;
    const moved = observeFileApproval({
      rows: [], terminal: shellTerminal, screens: [screen, RUNNING], statusText,
      onReadLiveTerminal: (cur) => {
        if (!clicking) return cur;
        reads += 1;
        const cwd = reads === 1 ? firstFg : secondFg;
        const fg = cur.foreground === null || cur.foreground === undefined ? cur.foreground : { ...cur.foreground, cwd };
        return { ...cur, foreground: fg };
      },
    });
    opened.push(moved);
    const card = await moved.list();
    expect(card?.answerableOnBoard).toBe(true);
    clicking = true;
    expect((await moved.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect(moved.terminal.keys()).toEqual([]);
  }
});
