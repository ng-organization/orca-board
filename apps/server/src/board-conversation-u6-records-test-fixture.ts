export type U6Record = Readonly<Record<string, unknown>>;

export const U6_LONG_CMD =
  "pnpm --filter @demo/u6-long-cmd run verify:mobile --cache-dir /var/cache/u6/alpha/beta/gamma/delta/epsilon/zeta --report json --retry 2 --u6-long-end";

const BASE_MS = Date.parse("2026-12-10T09:00:00.000Z");

const isoAt = (base: number, sec: number): string => new Date(base + sec * 1_000).toISOString();
const ownerRec = (ts: string, content: unknown): U6Record => ({ type: "user", timestamp: ts, message: { content } });
const aiRec = (ts: string, content: unknown): U6Record => ({ type: "assistant", timestamp: ts, message: { content } });

function toolPair(
  base: number,
  sec: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  out: string,
  isError = false,
): readonly U6Record[] {
  return [
    aiRec(isoAt(base, sec), [{ type: "tool_use", id, name, input }]),
    ownerRec(isoAt(base, sec + 1), [{ type: "tool_result", tool_use_id: id, content: out, ...(isError ? { is_error: true } : {}) }]),
  ];
}

function buildCommandAndSearchRecords(): U6Record[] {
  const cmds = [
    ["rg --line-number safe-area-u6-cmd1 src/styles/", false],
    ["sed -n 1,40p src/styles/u6-cmd2.css", false],
    ["sed -n 1,50p src/styles/u6-cmd3.css", false],
    ["pnpm test:layout --width 390 --tag u6-cmd4-fail", true],
    ["node scripts/fix-u6-cmd5.mjs", false],
    ["pnpm test:layout --width 390 --tag u6-cmd6-pass", false],
    ["pnpm typecheck --filter u6-cmd7", false],
    ["pnpm lint --quiet --tag u6-cmd8", false],
  ] as const;
  const recs: U6Record[] = [
    ownerRec(isoAt(BASE_MS, 1), "U6_OWNER_BUBBLE_MSG Please check mobile typography and tool folding."),
    aiRec(isoAt(BASE_MS, 2), [{ type: "text", text: "U6_CMD_INTRO Starting command checks for layout and lint." }]),
  ];
  cmds.forEach(([cmd, fail], idx) => {
    recs.push(...toolPair(BASE_MS, 4 + idx * 2, `toolu_u6_cmd_${String(idx + 1)}`, "Bash", { command: cmd }, fail ? "Exit code 1: u6-cmd4 failed" : "ok", fail));
  });
  recs.push(aiRec(isoAt(BASE_MS, 24), [{ type: "text", text: "U6_MIDDLE_AI_SPLIT_REPLY Step 4 failed; fixed it and running two follow-up checks." }]));
  recs.push(...toolPair(BASE_MS, 26, "toolu_u6_after_1", "Bash", { command: "pnpm verify --tag u6-after-cmd1" }, "ok"));
  recs.push(...toolPair(BASE_MS, 28, "toolu_u6_after_2", "Bash", { command: "pnpm verify --tag u6-after-cmd2" }, "ok"));
  recs.push(aiRec(isoAt(BASE_MS, 30), [{ type: "text", text: "U6_READ_SEARCH_INTRO Reading related files and searching references." }]));
  for (let i = 1; i <= 5; i += 1) {
    recs.push(...toolPair(BASE_MS, 30 + i * 2, `toolu_u6_read_${String(i)}`, "Read", { file_path: `src/u6-read-${String(i)}.ts` }, `content ${String(i)}`));
  }
  recs.push(...toolPair(BASE_MS, 42, "toolu_u6_grep", "Grep", { pattern: "U6_GREP_PATTERN_ALPHA", path: "src/" }, "src/u6-read-1.ts:10"));
  recs.push(...toolPair(BASE_MS, 44, "toolu_u6_glob", "Glob", { pattern: "src/**/*.u6-glob.ts" }, "src/u6-read-2.ts"));
  return recs;
}

export function buildU6HistoryRecords(): readonly U6Record[] {
  const recs = buildCommandAndSearchRecords();
  recs.push(aiRec(isoAt(BASE_MS, 46), [{ type: "text", text: "U6_DIFF_SINGLE_INTRO Updated a single stylesheet for diff inspection." }]));
  recs.push(...toolPair(BASE_MS, 48, "toolu_u6_diff_1", "Edit", {
    file_path: "src/u6-single-diff.css",
    old_string: "/* ctx-top */\ncolor: old-u6-del-1;\nmargin: old-u6-del-2;\n/* ctx-bot */",
    new_string: "/* ctx-top */\nfont-size: 16px; /* u6-add-1 */\nline-height: 1.6; /* u6-add-2 */\npadding: 0; /* u6-add-3 */\n/* ctx-bot */",
  }, "updated"));
  recs.push(aiRec(isoAt(BASE_MS, 52), [{ type: "text", text: "U6_DIFF_MULTI_INTRO Updated two source files consecutively." }]));
  recs.push(...toolPair(BASE_MS, 54, "toolu_u6_diff_m1", "Edit", {
    file_path: "src/u6-multi-a.ts",
    old_string: "const keepA = 1;\nconst oldA = 'u6-multi-a-del';",
    new_string: "const keepA = 1;\nconst newA1 = 'u6-multi-a-add1';\nconst newA2 = 'u6-multi-a-add2';",
  }, "updated"));
  recs.push(...toolPair(BASE_MS, 56, "toolu_u6_diff_m2", "Edit", {
    file_path: "src/u6-multi-b.ts",
    old_string: "const keepB = 1;\nconst d1 = 'u6-b-del1';\nconst d2 = 'u6-b-del2';\nconst d3 = 'u6-b-del3';",
    new_string: "const keepB = 1;\nconst a1 = 'u6-b-add1';",
  }, "updated"));
  recs.push(aiRec(isoAt(BASE_MS, 60), [{
    type: "text",
    text: "U6_FINAL_REPLY_MARK All checks finished cleanly; this reply intentionally spans multiple lines across mobile and desktop reading widths to verify 16px full-width body typography with a 1.6 line height ratio and zero bubble framing.",
  }]));
  return recs;
}

export function buildU6LiveBashRecords(nowMs: number): readonly U6Record[] {
  const recs: U6Record[] = [];
  for (let i = 1; i <= 5; i += 1) {
    recs.push(ownerRec(new Date(nowMs - 400_000 + i * 20_000).toISOString(), `Owner check round ${String(i)}.`));
    recs.push(aiRec(new Date(nowMs - 390_000 + i * 20_000).toISOString(), [{ type: "text", text: `Round ${String(i)} noted and continuing.` }]));
  }
  recs.push(aiRec(new Date(nowMs - 190_000).toISOString(), [{ type: "text", text: "U6_LIVE_BASH_INTRO Starting the test suite now." }]));
  recs.push(aiRec(new Date(nowMs - 185_000).toISOString(), [{ type: "tool_use", id: "toolu_u6_live_bash", name: "Bash", input: { command: "pnpm test" } }]));
  return recs;
}

export function buildU6LiveReadRecords(nowMs: number): readonly U6Record[] {
  return [
    ownerRec(new Date(nowMs - 30_000).toISOString(), "Please inspect the entry file."),
    aiRec(new Date(nowMs - 20_000).toISOString(), [{ type: "text", text: "U6_LIVE_READ_INTRO Reading the entry file now." }]),
    aiRec(new Date(nowMs - 15_000).toISOString(), [{ type: "tool_use", id: "toolu_u6_live_read", name: "Read", input: { file_path: "src/u6-live-app.ts" } }]),
  ];
}

export function buildU6LiveLongCmdRecords(nowMs: number): readonly U6Record[] {
  return [
    ownerRec(new Date(nowMs - 150_000).toISOString(), "Run the full mobile verification command."),
    aiRec(new Date(nowMs - 130_000).toISOString(), [{ type: "text", text: "U6_LIVE_LONG_INTRO Running the full long verification command." }]),
    aiRec(new Date(nowMs - 125_000).toISOString(), [{ type: "tool_use", id: "toolu_u6_live_long", name: "Bash", input: { command: U6_LONG_CMD } }]),
  ];
}
