import { afterEach, expect, it } from "vitest";
import { readApprovalBox, type ApprovalTerminal } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";

const HOME = "/home/dev";
const CWD = `${HOME}/demo-repo`;
const RUNNING = "✻ Running… (esc to interrupt)";
const WRITE_NOTE_STATUS = `approve Write: ${CWD}/note.txt`;
const WRITE_NOTE_A_STATUS = `approve Write: ${CWD}/note-a.txt`;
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
const RECORDED_WRITE_AFTER_DENY_LONG = claudeScreen("approval-write-after-deny-long");
const RECORDED_WRITE_AFTER_DENY_MULTI = claudeScreen("approval-write-after-deny-multi");
const RECORDED_WRITE_AFTER_DENY_WRAP_GT = claudeScreen("approval-write-after-deny-wrap188");
const RECORDED_WRITE_AFTER_DENY_QUOTE_GT = claudeScreen("approval-write-after-deny-quote");
const RECORDED_EDIT_NOTE = claudeScreen("approval-edit-note");
const RECORDED_DENIED_BLOCK = extractLinesContaining(RECORDED_WRITE_AFTER_DENIED, "$ touch made-two.txt", 1, 1);
const RECORDED_DENIED_LONG_BLOCK = extractLinesContaining(
  RECORDED_WRITE_AFTER_DENY_LONG,
  "$ touch made-long-file-number-01.txt",
  1,
  2,
);
const RECORDED_DENIED_MULTI_BLOCK = extractLinesContaining(
  RECORDED_WRITE_AFTER_DENY_MULTI,
  "$ touch made-a.txt",
  1,
  2,
);
const RECORDED_DENIED_WRAP_GT_BLOCK = extractLinesContaining(
  RECORDED_WRITE_AFTER_DENY_WRAP_GT,
  "$ echo aaaaaaaaaaaaaaaaaaaa",
  1,
  2,
);
const RECORDED_DENIED_QUOTE_GT_BLOCK = extractLinesContaining(
  RECORDED_WRITE_AFTER_DENY_QUOTE_GT,
  "$ cat > made-notes.md <<'EOF'",
  1,
  2,
);
const RECORDED_RUNNING_BLOCK = extractLinesContaining(claudeScreen("running-command"), "$ sleep 40 (25s)", 1, 1);
const CLEAN_WRITE_NOTE = replacePiece(RECORDED_WRITE_AFTER_DENIED, `${RECORDED_DENIED_BLOCK}\n\n\n`, "");

interface CommandSnippetSample {
  readonly name: string;
  readonly block: string;
  readonly explicitlyDenied: boolean;
}

function snippet(name: string, block: string, explicitlyDenied: boolean): CommandSnippetSample {
  return { name, block, explicitlyDenied };
}

const SAMPLE_DENIED_NBSP = snippet("实录已拒绝块（含 U+00A0）", RECORDED_DENIED_BLOCK, true);
const SAMPLE_DENIED_SPACE = snippet(
  "已拒绝块（⎿ 后全为普通空格）",
  RECORDED_DENIED_BLOCK.replaceAll("\u00a0", " "),
  true,
);
const SAMPLE_DENIED_TWO = snippet(
  "已拒绝多条调用（Did not run 2 calls + 普通空格）",
  [
    "  Did not run 2 calls",
    "  ⎿  $ rm -rf ./stale-cache",
    "  ⎿  Interrupted · What should Claude do instead?",
  ].join("\n"),
  true,
);
const SAMPLE_DENIED_LONG = snippet("实录已拒绝折行长命令块", RECORDED_DENIED_LONG_BLOCK, true);
const SAMPLE_DENIED_MULTI = snippet("实录已拒绝多行命令块", RECORDED_DENIED_MULTI_BLOCK, true);
const SAMPLE_DENIED_WRAP_GT = snippet(
  "实录已拒绝重定向前折行长命令块（第二行 > 开头）",
  RECORDED_DENIED_WRAP_GT_BLOCK,
  true,
);
const SAMPLE_DENIED_QUOTE_GT = snippet(
  "实录已拒绝多行引用命令块（第二行 > 开头）",
  RECORDED_DENIED_QUOTE_GT_BLOCK,
  true,
);
const SAMPLE_RUNNING_REAL = snippet("实录运行中块（带用时与 ctrl+b）", RECORDED_RUNNING_BLOCK, false);
const SAMPLE_RUNNING_NBSP = snippet(
  "运行中块（⎿ 后带 U+00A0）",
  RECORDED_RUNNING_BLOCK.replace("  ⎿  $", "  ⎿ \u00a0$"),
  false,
);
const SAMPLE_RUNNING_MULTI = snippet(
  "运行中多行命令（带用时与 ctrl+b）",
  [
    "  Running touch made-a.txt… · 12s",
    "  ⎿  $ touch made-a.txt",
    "     touch made-b.txt… (12s)",
    "     (ctrl+b to run in background)",
  ].join("\n"),
  false,
);
const SAMPLE_RUNNING_QUOTE_GT = snippet(
  "运行中多行引用命令（第二行 > 开头且带用时与 ctrl+b）",
  [
    "  Running cat > made-notes.md… · 12s",
    "  ⎿ \u00a0$ cat > made-notes.md <<'EOF'",
    "     > quoted line… (12s)",
    "     (ctrl+b to run in background)",
  ].join("\n"),
  false,
);
const SAMPLE_JUST_STARTED = snippet(
  "刚起跑尚无用时也无拒绝字样（Running 头）",
  ["  Running sleep 40", "  ⎿  $ sleep 40"].join("\n"),
  false,
);

const COMMAND_SNIPPET_SAMPLES: readonly CommandSnippetSample[] = [
  SAMPLE_DENIED_NBSP,
  SAMPLE_DENIED_SPACE,
  SAMPLE_DENIED_TWO,
  SAMPLE_DENIED_LONG,
  SAMPLE_DENIED_MULTI,
  SAMPLE_DENIED_WRAP_GT,
  SAMPLE_DENIED_QUOTE_GT,
  SAMPLE_RUNNING_REAL,
  SAMPLE_RUNNING_NBSP,
  SAMPLE_RUNNING_MULTI,
  SAMPLE_RUNNING_QUOTE_GT,
  SAMPLE_JUST_STARTED,
  snippet(
    "刚起跑尚无用时（Bash 调用头 + U+00A0）",
    ["● Bash(sleep 10)", "  ⎿ \u00a0$ sleep 10"].join("\n"),
    false,
  ),
  snippet(
    "刚起跑多行引用命令（第二行 > 开头、无用时也无拒绝字样）",
    [
      "● Bash(cat > made-notes.md <<'EOF'\n> quoted line…)",
      "  ⎿ \u00a0$ cat > made-notes.md <<'EOF'",
      "     > quoted line…",
    ].join("\n"),
    false,
  ),
  snippet(
    "分不清：缺少上一行 Did not run",
    [
      "  ⎿ \u00a0$ touch made-two.txt",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    false,
  ),
  snippet(
    "分不清：缺少下一行 Interrupted",
    ["  Did not run 1 call", "  ⎿ \u00a0$ touch made-two.txt"].join("\n"),
    false,
  ),
  snippet(
    "分不清：上下有拒绝字样但命令行带用时 (3s)",
    [
      "  Did not run 1 call",
      "  ⎿ \u00a0$ touch made-two.txt (3s)",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    false,
  ),
  snippet(
    "分不清：续行缩进不足 5 格（不像实录续行）",
    [
      "  Did not run 1 call",
      "  ⎿ \u00a0$ touch made-a.txt",
      "  touch made-b.txt…",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    false,
  ),
  snippet(
    "分不清：续行位置出现后台运行提示 (ctrl+b)",
    [
      "  Did not run 1 call",
      "  ⎿ \u00a0$ sleep 40",
      "     (ctrl+b to run in background)",
      "  ⎿ \u00a0Interrupted · What should Claude do instead?",
    ].join("\n"),
    false,
  ),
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
  const pairs: readonly (readonly CommandSnippetSample[])[] = [
    [SAMPLE_DENIED_NBSP, SAMPLE_DENIED_SPACE],
    [SAMPLE_DENIED_SPACE, SAMPLE_DENIED_TWO],
    [SAMPLE_DENIED_LONG, SAMPLE_DENIED_MULTI],
    [SAMPLE_DENIED_WRAP_GT, SAMPLE_DENIED_QUOTE_GT],
    [SAMPLE_DENIED_NBSP, SAMPLE_RUNNING_REAL],
    [SAMPLE_RUNNING_REAL, SAMPLE_DENIED_NBSP],
    [SAMPLE_DENIED_LONG, SAMPLE_RUNNING_MULTI],
    [SAMPLE_DENIED_WRAP_GT, SAMPLE_RUNNING_QUOTE_GT],
    [SAMPLE_RUNNING_QUOTE_GT, SAMPLE_DENIED_QUOTE_GT],
    [SAMPLE_RUNNING_MULTI, SAMPLE_DENIED_MULTI],
    [SAMPLE_DENIED_SPACE, SAMPLE_RUNNING_NBSP],
    [SAMPLE_RUNNING_NBSP, SAMPLE_DENIED_SPACE],
    [SAMPLE_DENIED_NBSP, SAMPLE_JUST_STARTED],
    [SAMPLE_JUST_STARTED, SAMPLE_DENIED_NBSP],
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

const VIEWPORT_COLUMNS = 200;

function appendSuffixWithinViewport(row: string, suffix: string): string {
  const maxRowLength = VIEWPORT_COLUMNS - suffix.length;
  return `${row.length > maxRowLength ? row.slice(0, maxRowLength) : row}${suffix}`;
}

function assertAnyLineWithElapsedSuffixIsPending(
  base: BoxBaseSample,
  name: string,
  block: string,
  elapsedSuffixes: readonly string[],
): void {
  const rows = block.split("\n");
  for (const [lineIdx, origRow] of rows.entries()) {
    for (const suffix of elapsedSuffixes) {
      const mutatedRows = [...rows];
      mutatedRows[lineIdx] = appendSuffixWithinViewport(origRow, suffix);
      const mutatedScreen = injectBeforeAnchor(base, [mutatedRows.join("\n")]);
      const tag = `${base.label} / ${name} / 第 ${String(lineIdx + 1)} 行加${suffix}`;
      expect(readApprovalBox(mutatedScreen, terminalFor(base.statusText)), tag).toEqual({
        ok: false,
        reason: "pending",
      });
    }
  }
}

it("性质：已拒绝命令块（单行、折行长命令、多行命令、多条调用）里随便哪一行加上用时后缀，都必须判为只读 pending", () => {
  const validDeniedBlocks: readonly { readonly name: string; readonly block: string }[] = [
    { name: "单行已拒绝块", block: RECORDED_DENIED_BLOCK },
    { name: "实录折行长命令已拒绝块", block: RECORDED_DENIED_LONG_BLOCK },
    { name: "实录多行命令已拒绝块", block: RECORDED_DENIED_MULTI_BLOCK },
    { name: "实录重定向前折行长命令已拒绝块", block: RECORDED_DENIED_WRAP_GT_BLOCK },
    { name: "实录第二行 > 开头多行命令已拒绝块", block: RECORDED_DENIED_QUOTE_GT_BLOCK },
    {
      name: "多条折行与多行调用已拒绝块",
      block: [
        "  Did not run 2 calls",
        ...RECORDED_DENIED_LONG_BLOCK.split("\n").slice(1, 3),
        ...RECORDED_DENIED_MULTI_BLOCK.split("\n").slice(1, 3),
        "  ⎿ \u00a0Interrupted · What should Claude do instead?",
      ].join("\n"),
    },
    {
      name: "含 > 开头续行的多条调用已拒绝块",
      block: [
        "  Did not run 2 calls",
        ...RECORDED_DENIED_WRAP_GT_BLOCK.split("\n").slice(1, 3),
        ...RECORDED_DENIED_QUOTE_GT_BLOCK.split("\n").slice(1, 3),
        "  ⎿ \u00a0Interrupted · What should Claude do instead?",
      ].join("\n"),
    },
  ];
  const elapsedSuffixes = [" (3s)", " (25s)", " (500ms)", " (1m 2s)"];

  for (const base of FILE_BOX_BASES) {
    for (const { name, block } of validDeniedBlocks) {
      expect(
        readApprovalBox(injectBeforeAnchor(base, [block]), terminalFor(base.statusText)).ok,
        `${base.label} / ${name}: 未加用时前应能认出`,
      ).toBe(true);
      assertAnyLineWithElapsedSuffixIsPending(base, name, block, elapsedSuffixes);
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

it("实录：拒绝过的长命令、多行命令折成两行留在屏上时，后面的写文件框与改文件框照常能按并选中 Yes", async () => {
  for (const [label, recordedScreen, deniedBlock] of [
    ["长命令被拒实录", RECORDED_WRITE_AFTER_DENY_LONG, RECORDED_DENIED_LONG_BLOCK],
    ["多行命令被拒实录", RECORDED_WRITE_AFTER_DENY_MULTI, RECORDED_DENIED_MULTI_BLOCK],
    ["重定向前折行长命令被拒实录", RECORDED_WRITE_AFTER_DENY_WRAP_GT, RECORDED_DENIED_WRAP_GT_BLOCK],
    ["第二行 > 开头多行命令被拒实录", RECORDED_WRITE_AFTER_DENY_QUOTE_GT, RECORDED_DENIED_QUOTE_GT_BLOCK],
  ] as const) {
    const writeOutcome = await listAndTryAllow(recordedScreen, WRITE_NOTE_A_STATUS);
    expect(writeOutcome, `${label} -> Write`).toEqual({
      answerable: true,
      summary: null,
      replyOk: true,
      taken: [{ stop: 0, ticked: [] }],
      keys: ["enter"],
    });

    const editScreen = injectBeforeAnchor(EDIT_BOX_BASE, [deniedBlock]);
    const editOutcome = await listAndTryAllow(editScreen, EDIT_NOTE_STATUS);
    expect(editOutcome, `${label} -> Edit`).toEqual({
      answerable: true,
      summary: null,
      replyOk: true,
      taken: [{ stop: 0, ticked: [] }],
      keys: ["enter"],
    });
  }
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

it("真在跑的多行命令（首行带用时、续行带用时、刚起跑尚无用时）留在屏上时，后面的写文件框与改文件框照旧只读且不按键", async () => {
  const runningMultilineBlocks = [
    [
      "  Running touch made-a.txt… · 8s",
      "  ⎿  $ touch made-a.txt (8s)",
      "     touch made-b.txt…",
      "     (ctrl+b to run in background)",
    ].join("\n"),
    [
      "  Running touch made-a.txt… · 8s",
      "  ⎿ \u00a0$ touch made-a.txt",
      "     touch made-b.txt… (8s)",
      "     (ctrl+b to run in background)",
    ].join("\n"),
    [
      "● Bash(touch made-a.txt\ntouch made-b.txt)",
      "  ⎿ \u00a0$ touch made-a.txt",
      "     touch made-b.txt…",
    ].join("\n"),
  ];
  for (const base of FILE_BOX_BASES) {
    for (const block of runningMultilineBlocks) {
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
