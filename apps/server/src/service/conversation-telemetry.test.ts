import { ConversationSessionIdSchema, OutputRefIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createAgyConversationReader } from "../adapters/agy-reader.ts";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { readBackwardJsonlChunk } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { agyLongTailAfter, agyPlanner, agyRounds } from "../agy-transcript-test-fixture.ts";
import {
  applyRawTelemetryUpdate,
  buildConversationTelemetry,
  createRawConversationTelemetry,
  extractArgvFlag,
  resolveSessionPageTelemetry,
  scanBackwardForMissingClaudeTelemetry,
} from "./conversation-telemetry.ts";
import { appendExplicitEffortArg } from "./work-group-spawn-helpers.ts";

const READER = createClaudeConversationReader();
const AGY_READER = createAgyConversationReader();
const SESSION_ID = ConversationSessionIdSchema.parse("sess-boundary-1");

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t1", name: "claude", parent: null, labels: {}, argv: ["claude"], cwd: "/tmp",
    state: "live", created_ms: 1, title: "", turn: 1, reported: true, pid: 123,
    status: { state: "idle", app: "claude-code" }, ...overrides,
  };
}

function makeSliceReaderFromContent(expectedPath: string, content: string): FileSliceReaderPort {
  const buf = Buffer.from(content, "utf8");
  return {
    statFile: (filePath) => Promise.resolve({ exists: filePath === expectedPath, inode: "1", sizeBytes: buf.length, mtimeMs: 0 }),
    readRange: (filePath, offset, length) => Promise.resolve({
      exists: filePath === expectedPath, inode: "1", sizeBytes: buf.length, offsetBytes: offset, bytes: buf.subarray(offset, offset + length),
    }),
    readTail: (filePath, maxBytes) => {
      const start = Math.max(0, buf.length - maxBytes);
      return Promise.resolve({ exists: filePath === expectedPath, inode: "1", sizeBytes: buf.length, offsetBytes: start, bytes: buf.subarray(start) });
    },
  };
}

function parseTelemetryLines(rawLines: readonly Record<string, unknown>[], reader = READER) {
  const state = createRawConversationTelemetry();
  const effects = rawLines.flatMap((rawLine) => reader.parseLine(JSON.stringify(rawLine), {
    sessionId: SESSION_ID, byteOffset: 0, filePath: "/tmp/s.jsonl", fullFilePath: null,
    registerOutput: () => OutputRefIdSchema.parse("out_test_1"),
  }));
  for (const eff of effects) {
    if (eff.kind === "telemetry") applyRawTelemetryUpdate(state, eff.update);
  }
  return state;
}

const parseTelemetryLine = (rawLine: Record<string, unknown>, reader = READER) => parseTelemetryLines([rawLine], reader);

/** One Claude Code reply record: `tokens` are input / cache creation / cache read. */
function claudeReply(model: string, tokens: readonly [number, number, number], effort?: string): Record<string, unknown> {
  const [input, cacheCreation, cacheRead] = tokens;
  return {
    type: "assistant", ...(effort !== undefined ? { effort } : {}),
    message: {
      model, content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: input, cache_creation_input_tokens: cacheCreation, cache_read_input_tokens: cacheRead, output_tokens: 320 },
    },
  };
}

it("extracts perTurnEffort, prefers effort over perTurnEffort, sums partial usage, and omits empty usage", () => {
  expect(parseTelemetryLine({
    type: "assistant", perTurnEffort: "medium",
    message: { model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1_500 } },
  })).toEqual({ modelId: "claude-opus-5-5", effort: "medium", usedTokens: 1_500 });

  expect(parseTelemetryLine({
    type: "assistant", effort: "xhigh", perTurnEffort: "low",
    message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }], usage: { output_tokens: 99 } },
  })).toEqual({ modelId: "claude-sonnet-5-5", effort: "xhigh", usedTokens: null });
});

it("sums all three Claude input token fields of the latest reply and skips <synthetic> records", () => {
  const older = claudeReply("claude-sonnet-5-5", [1_000, 9_000, 40_000], "low");
  const latest = claudeReply("claude-opus-5-5", [1_200, 35_800, 200_000], "xhigh");
  expect(parseTelemetryLines([older, latest, claudeReply("<synthetic>", [0, 0, 0])])).toEqual({
    modelId: "claude-opus-5-5", effort: "xhigh", usedTokens: 237_000,
  });
});

it("reports no effort when the latest Claude reply omits it, and resets usage to postTokens after compaction", () => {
  const withEffort = claudeReply("claude-opus-5-5", [2_000, 35_000, 200_000], "high");
  const withoutEffort = claudeReply("claude-opus-5-5", [5_000, 15_000, 80_000]);
  const compacted = { type: "system", subtype: "compact_boundary", content: "Conversation compacted", compactMetadata: { preTokens: 100_000, postTokens: 41_000 } };
  expect(parseTelemetryLines([withEffort, withoutEffort])).toEqual({ modelId: "claude-opus-5-5", effort: null, usedTokens: 100_000 });
  expect(parseTelemetryLines([withEffort, compacted])).toEqual({ modelId: "claude-opus-5-5", effort: "high", usedTokens: 41_000 });
});

it("extracts agy PLANNER_RESPONSE tokens (including omitted cache_read_tokens) and scans backward past >256KB tails", async () => {
  expect(parseTelemetryLine(agyPlanner(1, { model: "claude-opus-5-5-high", input: 5_388, cacheRead: 444_612, output: 560 }, "done"), AGY_READER)).toEqual({
    modelId: "claude-opus-5-5-high", effort: null, usedTokens: 450_000,
  });
  expect(parseTelemetryLine(agyPlanner(2, { input: 930_000, output: 210 }, "no cache field"), AGY_READER)).toEqual({
    modelId: null, effort: null, usedTokens: 930_000,
  });

  const records = agyLongTailAfter(
    agyRounds("claude-opus-5-5-high", [{ input: 4_000, cacheRead: 100_000, output: 300 }], { input: 12_000, cacheRead: 608_000, output: 450 }),
    90,
  );
  const content = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const fileReader = makeSliceReaderFromContent("/tmp/agy-big.jsonl", content);
  const tailChunk = await readBackwardJsonlChunk(fileReader, "/tmp/agy-big.jsonl", null, 256 * 1024);
  expect(tailChunk.chunkStartOffset).toBeGreaterThan(0);
  const resolved = await resolveSessionPageTelemetry({
    includeQueue: true, pageExists: true, earliestOffset: tailChunk.chunkStartOffset,
    pageTelemetry: createRawConversationTelemetry(),
    terminal: makeTerminal({ labels: { "orca.managed": "1", "orca.model": "claude-opus-5-5-high" }, argv: ["agy"] }),
    session: { provider: "agy", sessionId: SESSION_ID, filePath: "/tmp/agy-big.jsonl", fullFilePath: null, fileExists: true },
    fileReader, providerReader: AGY_READER,
  });
  expect(resolved.usedTokens).toBe(620_000);
});

it("falls back to terminal argv/foreground.argv before the first reply and prefers JSONL afterward", () => {
  const terminal = makeTerminal({
    argv: ["claude", "--model", "claude-sonnet-5-5"],
    foreground: { pid: 123, name: "claude", argv: ["claude", "--model=claude-opus-5-5", "--effort", "high"], cwd: "/tmp" },
  });
  expect(buildConversationTelemetry(terminal, "claude_code", createRawConversationTelemetry())).toEqual({
    modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: "high", contextUsage: null, contextUsageMissing: { status: "no_reply_yet" },
  });
  expect(buildConversationTelemetry(terminal, "claude_code", { modelId: "claude-haiku-5-5", effort: null, usedTokens: 50_000 })).toEqual({
    modelId: "claude-haiku-5-5", modelShortName: "Haiku 5.5", modelFullName: "Claude Haiku 5.5", effort: null,
    contextUsage: { usedTokens: 50_000, maxTokens: 1_000_000, usedPct: 5 },
  });
  expect(extractArgvFlag(["agy", "--effort=xhigh", "--model", "gemini-4-neon-high"], "--effort")).toBe("xhigh");
});

it("prefers orchestration labels over the Claude record for model and effort but keeps the recorded usage", () => {
  const terminal = makeTerminal({ labels: { "orca.managed": "1", "orca.model": "claude-opus-5-5", "orca.effort": "max" } });
  expect(buildConversationTelemetry(terminal, "claude_code", { modelId: "claude-sonnet-5-5", effort: "low", usedTokens: 300_000 })).toMatchObject({
    modelId: "claude-opus-5-5", effort: "max", contextUsage: { usedTokens: 300_000, maxTokens: 1_000_000, usedPct: 30 },
  });
});

const managedAgy = (model: string, effort?: string): HerdrTerminal =>
  makeTerminal({ argv: ["agy"], labels: { "orca.managed": "1", "orca.model": model, ...(effort !== undefined ? { "orca.effort": effort } : {}) } });
const manualAgy = (...flags: readonly string[]): HerdrTerminal => makeTerminal({ argv: ["agy", ...flags] });

it.each([
  { how: "labels, explicit effort", terminal: managedAgy("gemini-4-neon-high", "max"), modelId: "gemini-4-neon-high", effort: "max" },
  { how: "labels, effort suffix", terminal: managedAgy("gemini-4-neon-xhigh"), modelId: "gemini-4-neon-xhigh", effort: "xhigh" },
  { how: "argv, effort suffix", terminal: manualAgy("--model", "gemini-helium-high"), modelId: "gemini-helium-high", effort: "high" },
  { how: "argv, explicit effort", terminal: manualAgy("--model", "gemini-4-carbon-high", "--effort", "low"), modelId: "gemini-4-carbon-high", effort: "low" },
  { how: "neither", terminal: manualAgy(), modelId: null, effort: null },
])("resolves the agy model and effort from $how", ({ terminal, modelId, effort }) => {
  expect(buildConversationTelemetry(terminal, "agy", createRawConversationTelemetry())).toMatchObject({ modelId, effort, contextUsage: null });
});

const SONNET = "claude-sonnet-5-5-high";
const OPUS = "claude-opus-5-5-high";
const UNKNOWN = "acme-unknown-model";

it.each([
  { how: "labels", terminal: managedAgy(SONNET), recorded: SONNET, model: SONNET, usedTokens: 450_000, usedPct: 45 },
  { how: "argv", terminal: manualAgy("--model", OPUS), recorded: OPUS, model: OPUS, usedTokens: 750_000, usedPct: 75 },
  { how: "labels when the record omits the model", terminal: managedAgy(SONNET), recorded: null, model: SONNET, usedTokens: 120_000, usedPct: 12 },
  { how: "the record when the terminal names no model", terminal: manualAgy(), recorded: OPUS, model: OPUS, usedTokens: 930_000, usedPct: 93 },
])("computes agy context usage against the window of the model from $how", ({ terminal, recorded, model, usedTokens, usedPct }) => {
  const telemetry = buildConversationTelemetry(terminal, "agy", { modelId: recorded, effort: null, usedTokens });
  expect(telemetry.modelId).toBe(model);
  expect(telemetry.contextUsage).toMatchObject({ usedTokens, maxTokens: 1_000_000 });
  expect(telemetry.contextUsage?.usedPct).toBeCloseTo(usedPct, 6);
});

it.each([
  { how: "a labelled model with an unknown window", terminal: managedAgy(UNKNOWN), recorded: UNKNOWN, usedTokens: 450_000 },
  { how: "an argv model with an unknown window", terminal: manualAgy("--model", UNKNOWN), recorded: UNKNOWN, usedTokens: 450_000 },
  { how: "no model at all", terminal: manualAgy(), recorded: null, usedTokens: 450_000 },
  { how: "a known window without recorded usage", terminal: managedAgy(SONNET), recorded: SONNET, usedTokens: null },
])("reports no agy context usage for $how", ({ terminal, recorded, usedTokens }) => {
  expect(buildConversationTelemetry(terminal, "agy", { modelId: recorded, effort: null, usedTokens }).contextUsage).toBeNull();
});

it("scans backward beyond the initial 256KB tail chunk without overwriting newer compact_boundary postTokens", async () => {
  const assistant = JSON.stringify({
    type: "assistant", effort: "high",
    message: {
      model: "claude-opus-5-5", content: [{ type: "text", text: "earlier reply" }],
      usage: { input_tokens: 200_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
  const compact = JSON.stringify({
    type: "system", subtype: "compact_boundary", content: "Conversation compacted",
    compactMetadata: { trigger: "auto", preTokens: 200_000, postTokens: 32_000 },
  });
  const fillerLine = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(4_000) } });
  const content = `${assistant}\n${compact}\n${Array.from({ length: 80 }, () => fillerLine).join("\n")}\n`;
  const scanned = await scanBackwardForMissingClaudeTelemetry({
    fileReader: makeSliceReaderFromContent("/tmp/big.jsonl", content), providerReader: READER,
    session: { provider: "claude_code", sessionId: SESSION_ID, filePath: "/tmp/big.jsonl", fullFilePath: null, fileExists: true },
    startBeforeOffset: Buffer.byteLength(content, "utf8"), current: createRawConversationTelemetry(),
  });
  expect(scanned).toEqual({ modelId: "claude-opus-5-5", effort: "high", usedTokens: 32_000 });
});

it("does not duplicate existing --effort flags or touch non-claude/non-agy adapters", () => {
  expect(appendExplicitEffortArg(["claude", "--effort", "low"], { effort: "max", model: "claude-opus-5-5" }, { adapter: "builtin:claude_code" })).toEqual(["claude", "--effort", "low"]);
  expect(appendExplicitEffortArg(["agy", "--effort=high"], { effort: "xhigh", model: "gemini-helium" }, { adapter: "builtin:agy" })).toEqual(["agy", "--effort=high"]);
  expect(appendExplicitEffortArg(["codex", "--model", "x"], { effort: "max", model: "x" }, { adapter: "builtin:codex" })).toEqual(["codex", "--model", "x"]);
  expect(appendExplicitEffortArg(["agy", "--model", "gemini-helium-high"], { effort: "xhigh", model: "gemini-helium-high" }, { adapter: "builtin:agy" })).toEqual([
    "agy", "--model", "gemini-helium-high",
  ]);
});
