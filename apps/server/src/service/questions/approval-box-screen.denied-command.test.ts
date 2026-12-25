import { afterEach, expect, it } from "vitest";
import { readApprovalBox, type ApprovalTerminal } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const RUNNING = "✻ Running… (esc to interrupt)";
const WRITE_NOTE_STATUS = `approve Write: ${CWD}/note.txt`;
const EDIT_NOTE_STATUS = `approve Update: ${CWD}/note.txt`;

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const ask of opened.splice(0)) ask.close();
});

function terminalFor(message: string): ApprovalTerminal {
  return { state: "blocked", kind: "permission", message, cwd: CWD, homeDir: HOME };
}

function replacePiece(source: string, target: string, next: string): string {
  if (!source.includes(target)) throw new Error(`画面夹具里缺少片段：${target}`);
  return source.replace(target, () => next);
}

function extractLinesContaining(screen: string, marker: string, before: number, after: number): string {
  const lines = screen.split("\n");
  const at = lines.findIndex((row) => row.includes(marker));
  if (at < 0) throw new Error(`画面夹具里找不到标记行：${marker}`);
  return lines.slice(at - before, at + after + 1).join("\n");
}

const RECORDED_WRITE_AFTER_DENIED = claudeScreen("approval-write-after-denied");
const RECORDED_EDIT_NOTE = claudeScreen("approval-edit-note");
const RECORDED_DENIED_BLOCK = extractLinesContaining(RECORDED_WRITE_AFTER_DENIED, "$ touch made-two.txt", 1, 1);
const RECORDED_RUNNING_BLOCK = extractLinesContaining(claudeScreen("running-command"), "$ sleep 40 (25s)", 1, 1);
const CLEAN_WRITE_NOTE = replacePiece(RECORDED_WRITE_AFTER_DENIED, `${RECORDED_DENIED_BLOCK}\n\n\n`, "");

interface CommandSnippetSample {
  readonly name: string;
  readonly block: string;
  readonly explicitlyDenied: boolean;
}

const COMMAND_SNIPPET_SAMPLES: readonly CommandSnippetSample[] = [
  {
    name: "实录已拒绝块（含 U+00A0）",
    block: RECORDED_DENIED_BLOCK,
    explicitlyDenied: true,
  },
  {
    name: "已拒绝块（⎿ 后全为普通空格）",
    block: RECORDED_DENIED_BLOCK.replaceAll("\u00a0", " "),
    explicitlyDenied: true,
  },
  {
    name: "已拒绝多条调用（Did not run 2 calls + 普通空格）",
    block: [
      "  Did not run 2 calls",
      "  ⎿  $ rm -rf ./stale-cache",
      "  ⎿  Interrupted · What should Claude do instead?",
    ].join("\n"),
    explicitlyDenied: true,
  },
  {
    name: "实录运行中块（带用时与 ctrl+b）",
    block: RECORDED_RUNNING_BLOCK,
    explicitlyDenied: false,
  },
  {
    name: "运行中块（⎿ 后带 U+00A0）",
    block: RECORDED_RUNNING_BLOCK.replace("  ⎿  $", "  ⎿ \u00a0$"),
    explicitlyDenied: false,
  },
  {
    name: "刚起跑尚无用时也无拒绝字样（Running 头）",
    block: ["  Running sleep 40", "  ⎿  $ sleep 40"].join("\n"),
    explicitlyDenied: false,
  },
  {
    name: "刚起跑尚无用时（Bash 调用头 + U+00A0）",
    block: ["● Bash(sleep 10)", "  ⎿ \u00a0$ sleep 10"].join("\n"),
    explicitlyDenied: false,
  },
  {
    name: "分不清：缺少上一行 Did not run",
    block: [
      "  ⎿ \u00a0$ touch made-two.txt",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    explicitlyDenied: false,
  },
  {
    name: "分不清：缺少下一行 Interrupted",
    block: ["  Did not run 1 call", "  ⎿ \u00a0$ touch made-two.txt"].join("\n"),
    explicitlyDenied: false,
  },
  {
    name: "分不清：上下有拒绝字样但命令行带用时 (3s)",
    block: [
      "  Did not run 1 call",
      "  ⎿ \u00a0$ touch made-two.txt (3s)",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    explicitlyDenied: false,
  },
];

interface BoxBaseSample {
  readonly label: string;
  readonly baseScreen: string;
  readonly anchor: string;
  readonly statusText: string;
}

const WRITE_BOX_BASE: BoxBaseSample = {
  label: "Write 新建框",
  baseScreen: CLEAN_WRITE_NOTE,
  anchor: "⏺ Write(note.txt)",
  statusText: WRITE_NOTE_STATUS,
};
const EDIT_BOX_BASE: BoxBaseSample = {
  label: "Edit 改文件框",
  baseScreen: RECORDED_EDIT_NOTE,
  anchor: "⏺ Update(note.txt)",
  statusText: EDIT_NOTE_STATUS,
};
const FILE_BOX_BASES: readonly BoxBaseSample[] = [WRITE_BOX_BASE, EDIT_BOX_BASE];

function injectBeforeAnchor(base: BoxBaseSample, blocks: readonly string[]): string {
  return replacePiece(base.baseScreen, base.anchor, `${blocks.join("\n\n")}\n\n${base.anchor}`);
}

function buildPropertySequences(): readonly (readonly CommandSnippetSample[])[] {
  const singles = COMMAND_SNIPPET_SAMPLES.map((sample) => [sample]);
  const [deniedNbsp, deniedSpace, deniedTwo, runningReal, runningNbsp, justStarted] = COMMAND_SNIPPET_SAMPLES;
  if (
    deniedNbsp === undefined ||
    deniedSpace === undefined ||
    deniedTwo === undefined ||
    runningReal === undefined ||
    runningNbsp === undefined ||
    justStarted === undefined
  ) {
    throw new Error("命令块样本表不完整");
  }
  const pairs: readonly (readonly CommandSnippetSample[])[] = [
    [deniedNbsp, deniedSpace],
    [deniedSpace, deniedTwo],
    [deniedNbsp, runningReal],
    [runningReal, deniedNbsp],
    [deniedSpace, runningNbsp],
    [runningNbsp, deniedSpace],
    [deniedNbsp, justStarted],
    [justStarted, deniedNbsp],
  ];
  return [...singles, ...pairs];
}

async function listAndTryAllow(screen: string, statusText: string) {
  const ask = observeHandStartedClaude({
    screens: [screen, RUNNING],
    waitingKind: "approval",
    statusText,
    homeDir: HOME,
  });
  opened.push(ask);
  const card = await ask.list();
  const reply = await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" });
  return {
    answerable: card?.answerableOnBoard ?? false,
    summary: card?.approval?.summary ?? null,
    replyOk: reply.ok,
    taken: ask.terminal.taken(),
    keys: ask.terminal.keys(),
  };
}

it("性质：改文件框上方只要有一条未明确标成已拒绝的 ⎿ $ 命令行就一律只读 pending，全部明确标成已拒绝时才可按", () => {
  const sequences = buildPropertySequences();
  for (const base of FILE_BOX_BASES) {
    for (const seq of sequences) {
      const screen = injectBeforeAnchor(
        base,
        seq.map((item) => item.block),
      );
      const allDenied = seq.every((item) => item.explicitlyDenied);
      const label = `${base.label} <- [${seq.map((item) => item.name).join(" + ")}]`;
      const reading = readApprovalBox(screen, terminalFor(base.statusText));
      expect(reading.ok, label).toBe(allDenied);
      expect(reading.ok ? null : reading.reason, label).toBe(allDenied ? null : "pending");
    }
  }
});

it("拒绝过的命令还留在屏上时，后面的实录写文件框与改文件框照常能按并选中 Yes", async () => {
  const writeOutcome = await listAndTryAllow(RECORDED_WRITE_AFTER_DENIED, WRITE_NOTE_STATUS);
  expect(writeOutcome).toEqual({
    answerable: true,
    summary: null,
    replyOk: true,
    taken: [{ stop: 0, ticked: [] }],
    keys: ["enter"],
  });

  const editAfterDenied = injectBeforeAnchor(EDIT_BOX_BASE, [RECORDED_DENIED_BLOCK]);
  const editOutcome = await listAndTryAllow(editAfterDenied, EDIT_NOTE_STATUS);
  expect(editOutcome).toEqual({
    answerable: true,
    summary: null,
    replyOk: true,
    taken: [{ stop: 0, ticked: [] }],
    keys: ["enter"],
  });
});

it("真在跑的命令（实录带用时与 ctrl+b to run in background）留在屏上时，后面的写文件框与改文件框照旧只读且不按键", async () => {
  for (const base of FILE_BOX_BASES) {
    const withRunning = injectBeforeAnchor(base, [RECORDED_RUNNING_BLOCK]);
    expect(readApprovalBox(withRunning, terminalFor(base.statusText))).toEqual({ ok: false, reason: "pending" });
    const outcome = await listAndTryAllow(withRunning, base.statusText);
    expect(outcome).toEqual({
      answerable: false,
      summary: "pending",
      replyOk: false,
      taken: [],
      keys: [],
    });
  }
});

it("刚起跑、还没显示用时、也没有任何拒绝字样的命令行留在屏上时，照旧只读且不按键", async () => {
  const justStartedBlocks = [
    ["  Running sleep 40", "  ⎿  $ sleep 40"].join("\n"),
    ["● Bash(sleep 10)", "  ⎿  $ sleep 10"].join("\n"),
  ];
  for (const base of FILE_BOX_BASES) {
    for (const block of justStartedBlocks) {
      const screen = injectBeforeAnchor(base, [block]);
      expect(readApprovalBox(screen, terminalFor(base.statusText))).toEqual({ ok: false, reason: "pending" });
      const outcome = await listAndTryAllow(screen, base.statusText);
      expect(outcome).toEqual({
        answerable: false,
        summary: "pending",
        replyOk: false,
        taken: [],
        keys: [],
      });
    }
  }
});

it("屏上既有一条拒绝过的、又有一条真在跑的命令（两种先后次序）：一律只读且不按键；拿掉真在跑的那条后能按", async () => {
  for (const base of FILE_BOX_BASES) {
    const deniedOnly = injectBeforeAnchor(base, [RECORDED_DENIED_BLOCK]);
    expect(readApprovalBox(deniedOnly, terminalFor(base.statusText)).ok, `${base.label}: 只留拒绝块应可按`).toBe(true);

    const deniedThenRunning = injectBeforeAnchor(base, [RECORDED_DENIED_BLOCK, RECORDED_RUNNING_BLOCK]);
    const runningThenDenied = injectBeforeAnchor(base, [RECORDED_RUNNING_BLOCK, RECORDED_DENIED_BLOCK]);
    for (const mixed of [deniedThenRunning, runningThenDenied]) {
      expect(readApprovalBox(mixed, terminalFor(base.statusText))).toEqual({ ok: false, reason: "pending" });
      const outcome = await listAndTryAllow(mixed, base.statusText);
      expect(outcome).toEqual({
        answerable: false,
        summary: "pending",
        replyOk: false,
        taken: [],
        keys: [],
      });
    }
  }
});

it("认法不靠 ⎿ 后面的不换行空格（U+00A0）：拒绝块换成普通空格照样能按，在跑或刚起跑块带 U+00A0 照样只读", async () => {
  const writeWithPlainSpaceDenied = RECORDED_WRITE_AFTER_DENIED.replaceAll("\u00a0", " ");
  expect(writeWithPlainSpaceDenied).not.toContain("\u00a0");
  const deniedPlainOutcome = await listAndTryAllow(writeWithPlainSpaceDenied, WRITE_NOTE_STATUS);
  expect(deniedPlainOutcome).toEqual({
    answerable: true,
    summary: null,
    replyOk: true,
    taken: [{ stop: 0, ticked: [] }],
    keys: ["enter"],
  });

  const runningWithNbsp = RECORDED_RUNNING_BLOCK.replaceAll("  ⎿  ", "  ⎿ \u00a0");
  const justStartedWithNbsp = ["  Running sleep 40", "  ⎿ \u00a0$ sleep 40"].join("\n");
  for (const block of [runningWithNbsp, justStartedWithNbsp]) {
    const screen = injectBeforeAnchor(WRITE_BOX_BASE, [block]);
    expect(readApprovalBox(screen, terminalFor(WRITE_NOTE_STATUS))).toEqual({ ok: false, reason: "pending" });
    const outcome = await listAndTryAllow(screen, WRITE_NOTE_STATUS);
    expect(outcome.answerable).toBe(false);
    expect(outcome.keys).toEqual([]);
  }
});
