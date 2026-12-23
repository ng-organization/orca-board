import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationSessionIdSchema, OutputRefIdSchema, hasUnscrubbedHomePath } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createAgyConversationReader } from "./agy-reader.ts";
import { createClaudeConversationReader } from "./claude-reader.ts";
import type { OutputSourceRef, ParseLineContext } from "./conversation-types.ts";
import { readBackwardJsonlChunk, readIncrementalJsonl, splitCompleteLinesFromBuffer } from "./jsonl-cursor-reader.ts";
import { createLocalFileSliceReader } from "./local-file-slice-reader.ts";
import { sanitizeExecutableName, sanitizeFilePath, sanitizeTerminalTitle, scrubHomePaths } from "./path-scrubber.ts";

const createdDirs: string[] = [];
const SESSION_ID = ConversationSessionIdSchema.parse("sess-test-1");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeCtx(overrides?: Partial<ParseLineContext>): {
  readonly ctx: ParseLineContext;
  readonly refs: OutputSourceRef[];
} {
  const refs: OutputSourceRef[] = [];
  let seq = 0;
  const ctx: ParseLineContext = {
    sessionId: SESSION_ID,
    byteOffset: 0,
    filePath: "/tmp/fake/session.jsonl",
    fullFilePath: null,
    homeDir: "/home/dev",
    registerOutput(ref: OutputSourceRef) {
      refs.push(ref);
      seq += 1;
      return OutputRefIdSchema.parse(`out-${String(seq)}`);
    },
    ...overrides,
  };
  return { ctx, refs };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("scrubs POSIX, macOS, Windows, file://, and double-slash home paths", () => {
  const fileScheme = ["file:", "", ""].join("/");
  const samples = [
    "/home/dev/project/app.ts",
    "//home/dev/secret.txt",
    "/Users/alex/repo/index.ts",
    `${fileScheme}/home/dev/notes.md`,
    "C:\\Users\\alex\\work\\file.ts",
  ];
  for (const sample of samples) {
    expect(hasUnscrubbedHomePath(scrubHomePaths(sample, "/home/dev"))).toBe(false);
  }
  expect(sanitizeFilePath("/home/dev/repo/a.ts", "/home/dev")).toBe("~/repo/a.ts");
  expect(sanitizeTerminalTitle("  bash \u001b[31m/home/dev/repo  ", "/home/dev")).toBe("bash ~/repo");
  expect(sanitizeExecutableName("/usr/bin/zsh")).toBe("zsh");
});

it("splits JSONL strictly on 0x0A, holds partial lines, and preserves U+2028/U+2029", () => {
  const line1 = `{"msg":"hello\u2028world\u2029!"}\n`;
  const buf = Buffer.from(`${line1}{"msg":"in-prog`, "utf8");
  const first = splitCompleteLinesFromBuffer(buf, 100);
  expect(first.lines).toHaveLength(1);
  expect(first.lines[0]?.text).toBe(`{"msg":"hello\u2028world\u2029!"}`);
  expect(first.consumedBytes).toBe(Buffer.byteLength(line1, "utf8"));
});

it("reads JSONL incrementally across partial writes and detects rotation/rewrite/truncation", async () => {
  const file = join(makeTempDir("orca-jsonl-"), "transcript.jsonl");
  const reader = createLocalFileSliceReader();

  writeFileSync(file, `{"n":1}\n{"n":2`, "utf8");
  const s1 = await readIncrementalJsonl(reader, file, null);
  expect(s1.lines.map((l) => l.text)).toEqual([`{"n":1}`]);
  expect(s1.rotated).toBe(false);

  writeFileSync(file, `{"n":1}\n{"n":2}\n`, "utf8");
  const s2 = await readIncrementalJsonl(reader, file, s1.nextCursor);
  expect(s2.rotated).toBe(false);
  expect(s2.lines.map((l) => l.text)).toEqual([`{"n":2}`]);

  writeFileSync(file, `{"n":9}\n{"n":8}\n`, "utf8");
  const s3 = await readIncrementalJsonl(reader, file, s2.nextCursor);
  expect(s3.rotated).toBe(true);
  expect(s3.lines.map((l) => l.text)).toEqual([`{"n":9}`, `{"n":8}`]);

  writeFileSync(file, `{"n":3}\n`, "utf8");
  const s4 = await readIncrementalJsonl(reader, file, s3.nextCursor);
  expect(s4.rotated).toBe(true);
  expect(s4.lines.map((l) => l.text)).toEqual([`{"n":3}`]);
});

it("pages JSONL backward across multi-chunk files on clean line boundaries", async () => {
  const file = join(makeTempDir("orca-jsonl-back-"), "big.jsonl");
  const lines = Array.from(Array(40).keys(), (i) => JSON.stringify({ idx: i, pad: "x".repeat(80) }));
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

  const reader = createLocalFileSliceReader();
  const collected: string[] = [];
  let endOffset: number | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await readBackwardJsonlChunk(reader, file, endOffset, 1024);
    collected.unshift(...chunk.lines.map((l) => l.text));
    if (chunk.chunkStartOffset === 0) break;
    endOffset = chunk.chunkStartOffset;
  }
  expect(collected).toEqual(lines);
});

it("claude-reader drops meta, sidechain, accounting, local-command records and reads ai-title", () => {
  const reader = createClaudeConversationReader();
  const { ctx } = makeCtx();
  const ignored = [
    JSON.stringify({ type: "user", isMeta: true, message: { content: "meta" } }),
    JSON.stringify({ type: "assistant", isSidechain: true, message: { content: "sub" } }),
    JSON.stringify({ type: "api-request-blob", payload: "secret" }),
    JSON.stringify({ type: "cost-state", usd: 1.2 }),
    JSON.stringify({ type: "user", message: { content: "<local-command-stdout>ok</local-command-stdout>" } }),
  ];
  for (const line of ignored) expect(reader.parseLine(line, ctx)).toEqual([{ kind: "ignore" }]);
  expect(reader.parseLine(JSON.stringify({ type: "ai-title", title: "Fix /home/dev/repo bug" }), ctx)).toEqual([
    { kind: "title", title: "Fix ~/repo bug" },
  ]);
  expect(reader.parseLine(JSON.stringify({ type: "ai-title", aiTitle: "Review /home/dev/repo PR" }), ctx)).toEqual([
    { kind: "title", title: "Review ~/repo PR" },
  ]);
  expect(reader.parseLine(JSON.stringify({ type: "ai-title", aiTitle: "   " }), ctx)).toEqual([{ kind: "ignore" }]);
  expect(reader.parseLine(JSON.stringify({ type: "future-meta", summary: { count: 1 }, title: null, message: {} }), ctx)).toEqual([
    { kind: "ignore" },
  ]);
});

it("claude-reader parses tool_use, Edit diff, tool_result, compact_boundary with home scrubbing", () => {
  const reader = createClaudeConversationReader();
  const { ctx } = makeCtx({ byteOffset: 10 });
  const assistantLine = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-06T10:00:00.000Z",
    message: {
      content: [
        { type: "thinking", thinking: "Inspecting /home/dev/app.ts" },
        { type: "tool_use", id: "tu_1", name: "Edit", input: { file_path: "/home/dev/app.ts", old_string: "a", new_string: "b" } },
        { type: "text", text: "Updated /home/dev/app.ts" },
      ],
    },
  });
  const effects = reader.parseLine(assistantLine, ctx);
  expect(effects).toHaveLength(3);
  expect(effects[1]).toMatchObject({
    kind: "append",
    block: { kind: "tool_call", toolCallId: "tu_1", fileDiff: { path: "~/app.ts", before: "a", after: "b" } },
  });

  const resultLine = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false }] },
  });
  expect(reader.parseLine(resultLine, ctx)[0]).toMatchObject({ kind: "update_tool", toolCallId: "tu_1", status: "succeeded" });

  const compactLine = JSON.stringify({ type: "system", subtype: "compact_boundary", content: "Compacted /home/dev/app.ts" });
  expect(reader.parseLine(compactLine, ctx)[0]).toMatchObject({
    kind: "append",
    block: { kind: "divider", reason: "compacted", summary: "Compacted ~/app.ts" },
  });
});

it("claude-reader resolves external tool-result files inside allowedRootDir and rejects symlinks", async () => {
  const dir = makeTempDir("orca-cl-res-");
  const allowedDir = join(dir, "tool-results");
  const outsideFile = join(dir, "secret.txt");
  mkdirSync(allowedDir, { recursive: true });
  const safeFile = join(allowedDir, "tu_1.txt");
  const linkFile = join(allowedDir, "link.txt");
  writeFileSync(safeFile, "output from /home/dev/work", "utf8");
  writeFileSync(outsideFile, "do-not-read", "utf8");
  symlinkSync(outsideFile, linkFile);

  const claude = createClaudeConversationReader();
  const sliceReader = createLocalFileSliceReader();
  const refFor = (filePath: string) =>
    ({ kind: "claude_tool_result_file", sessionId: SESSION_ID, filePath, allowedRootDir: allowedDir }) as const;
  expect(await claude.resolveFullOutput?.(refFor(safeFile), sliceReader, "/home/dev")).toBe("output from ~/work");
  expect(await claude.resolveFullOutput?.(refFor(linkFile), sliceReader, "/home/dev")).toBeNull();
  expect(await claude.resolveFullOutput?.(refFor(outsideFile), sliceReader, "/home/dev")).toBeNull();
});

it("agy-reader strips user wrappers, pairs tools with GENERIC, and ignores SYSTEM_MESSAGE", () => {
  const agy = createAgyConversationReader();
  const { ctx } = makeCtx();
  const userEffects = agy.parseLine(
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>hello boss</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" }),
    ctx,
  );
  expect(userEffects[0]).toMatchObject({ kind: "append", rawOwnerText: "hello boss", block: { kind: "owner_message", text: "hello boss" } });

  const plannerEffects = agy.parseLine(
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      thinking: "checking",
      content: "running tool",
      tool_calls: [{ id: "t1", name: "edit_file", args: { Path: "/home/dev/a.ts", Target: "x", Replacement: "y" } }],
    }),
    ctx,
  );
  expect(plannerEffects).toHaveLength(3);
  expect(plannerEffects[2]).toMatchObject({ kind: "append", block: { kind: "tool_call", fileDiff: { path: "~/a.ts", before: "x", after: "y" } } });
  expect(agy.parseLine(JSON.stringify({ type: "SYSTEM_MESSAGE", content: "sys" }), ctx)).toEqual([{ kind: "ignore" }]);
  expect(agy.parseLine(JSON.stringify({ type: "CHECKPOINT", content: "cp" }), ctx)[0]).toMatchObject({ kind: "append", block: { kind: "divider", reason: "compacted" } });
  expect(agy.parseLine(JSON.stringify({ type: "ERROR_MESSAGE", content: "boom" }), ctx)[0]).toMatchObject({
    kind: "append",
    block: { kind: "assistant_reply", isError: true, text: "boom" },
  });
});

it("agy-reader resolves truncated_fields on demand from transcript_full.jsonl", async () => {
  const fullPath = join(makeTempDir("orca-agy-"), "transcript_full.jsonl");
  writeFileSync(fullPath, `${JSON.stringify({ step_index: 2, type: "GENERIC", content: "FULL OUTPUT from /home/dev/repo" })}\n`, "utf8");
  const agy = createAgyConversationReader();
  const { ctx, refs } = makeCtx({ fullFilePath: fullPath });
  const genericEffects = agy.parseLine(
    JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "short preview", truncated_fields: ["content"] }),
    ctx,
  );
  expect(genericEffects[0]).toMatchObject({ kind: "update_last_pending_tool", status: "succeeded", outputTruncated: true });
  expect(refs[0]).toMatchObject({ kind: "agy_full_line", stepIndex: 2, field: "content" });
  const resolved = await agy.resolveFullOutput?.(refs[0] ?? { kind: "inline", sessionId: SESSION_ID, content: "" }, createLocalFileSliceReader(), "/home/dev");
  expect(resolved).toBe("FULL OUTPUT from ~/repo");
});

it("agy-reader isolates loadedSkill from USER_REQUEST/FILE examples, iterates matchAll, and strips unclosed wrappers", () => {
  const agy = createAgyConversationReader();
  const { ctx } = makeCtx();
  const parseUser = (stepIndex: number, content: string) =>
    agy.parseLine(JSON.stringify({ step_index: stepIndex, type: "USER_INPUT", content }), ctx);

  const pastedFake = parseUser(
    1,
    "<USER_REQUEST>log:\n<ADDITIONAL_METADATA>\n/fake is a [Slash Command]:\n</ADDITIONAL_METADATA></USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
  );
  expect(JSON.stringify(pastedFake)).not.toContain("loadedSkill");

  const fileMention = parseUser(
    2,
    '<USER_REQUEST>@[a.ts] read</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<FILE path="a.ts">\n/fake-in-file is a [Slash Command]:\n<SKILL>The user has explicitly invoked the (fake-in-file) skill</SKILL>\n</FILE>\n</ADDITIONAL_METADATA>',
  );
  expect(JSON.stringify(fileMention)).not.toContain("loadedSkill");

  const emojiTail = `${"a".repeat(199)}🚀`;
  const multi = parseUser(
    3,
    `<USER_REQUEST>/ok</USER_REQUEST>\n<ADDITIONAL_METADATA>\n/bad/slash is a [Slash Command]:\n/${emojiTail} is a [Slash Command]:\n</ADDITIONAL_METADATA>`,
  );
  expect(multi[0]).toMatchObject({ kind: "append", block: { kind: "owner_message", loadedSkill: "a".repeat(199) } });

  const unclosed = parseUser(
    4,
    "owner raw prompt\n<ADDITIONAL_METADATA>\n/real-skill is a [Slash Command]:\n/home/dev/.agents/skills/real-skill/SKILL.md\nSECRET_SKILL_BODY_TRUNCATED",
  );
  expect(unclosed[0]).toMatchObject({
    kind: "append",
    rawOwnerText: "owner raw prompt",
    block: { kind: "owner_message", text: "owner raw prompt", loadedSkill: "real-skill" },
  });
  expect(JSON.stringify(unclosed)).not.toContain("SECRET_SKILL_BODY_TRUNCATED");
  expect(JSON.stringify(unclosed)).not.toContain("SKILL.md");
});
