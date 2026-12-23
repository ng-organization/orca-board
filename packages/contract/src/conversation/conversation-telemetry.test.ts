import { expect, it } from "vitest";
import {
  AgentIdSchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  RoleEntrySchema,
  classifyContextUsageLevel,
  computeContextUsage,
  parseModelMetadata,
  scrubEmailFromAgentQuotaOutput,
  shouldApplyConversationEvent,
} from "../index.ts";

it("handles empty, whitespace, and unknown models with effort suffix without guessing", () => {
  expect(parseModelMetadata(null)).toEqual({
    modelId: null, modelShortName: null, modelFullName: null, effort: null, maxContextTokens: null,
  });
  expect(parseModelMetadata("   ", "medium")).toEqual({
    modelId: null, modelShortName: null, modelFullName: null, effort: "medium", maxContextTokens: null,
  });
  expect(parseModelMetadata("acme-custom-model-high")).toEqual({
    modelId: "acme-custom-model-high",
    modelShortName: "acme-custom-model-high",
    modelFullName: "acme-custom-model-high",
    effort: null,
    maxContextTokens: null,
  });
});

const ONE_MILLION = 1_000_000;

it.each([
  { raw: "claude-opus-5-5", short: "Opus 5.5", full: "Claude Opus 5.5", window: ONE_MILLION },
  { raw: "claude-sonnet-5-5", short: "Sonnet 5.5", full: "Claude Sonnet 5.5", window: ONE_MILLION },
  { raw: "claude-haiku-5-5", short: "Haiku 5.5", full: "Claude Haiku 5.5", window: ONE_MILLION },
  { raw: "claude-fable-5-2", short: "Fable 5.2", full: "Claude Fable 5.2", window: ONE_MILLION },
  { raw: "claude-mythos-5-1", short: "Mythos 5.1", full: "Claude Mythos 5.1", window: ONE_MILLION },
  { raw: "claude-sonnet-4-6-20260101", short: "Sonnet 4.6", full: "Claude Sonnet 4.6", window: ONE_MILLION },
  { raw: "CLAUDE-SONNET-4-5", short: "Sonnet 4.5", full: "Claude Sonnet 4.5", window: 200_000 },
  { raw: "claude-opus-4-5", short: "Opus 4.5", full: "Claude Opus 4.5", window: 200_000 },
  { raw: "claude-opus-4-5[1m]", short: "Opus 4.5", full: "Claude Opus 4.5", window: ONE_MILLION },
  { raw: "claude-haiku-4-5", short: "Haiku 4.5", full: "Claude Haiku 4.5", window: 200_000 },
  { raw: "claude-opus-4", short: "Opus 4", full: "Claude Opus 4", window: 200_000 },
])("parses Claude model $raw into its names and full context window ($window)", ({ raw, short, full, window }) => {
  expect(parseModelMetadata(raw)).toEqual({
    modelId: raw, modelShortName: short, modelFullName: full, effort: null, maxContextTokens: window,
  });
});

it.each(["claude-opus-6-1", "claude-haiku-4-6", "claude-fable-5-3"])(
  "names the unreleased Claude version %s but leaves its context window unknown",
  (raw) => {
    const parsed = parseModelMetadata(raw);
    expect(parsed.modelFullName).toMatch(/^Claude /u);
    expect(parsed.maxContextTokens).toBeNull();
  },
);

it.each([
  { raw: "gemini-4-neon-high", short: "Neon", full: "Gemini 4 Neon", effort: "high" },
  { raw: "gemini-4-neon-xhigh", short: "Neon", full: "Gemini 4 Neon", effort: "xhigh" },
  { raw: "gemini-helium-high", short: "Helium", full: "Gemini Helium", effort: "high" },
  { raw: "gemini-4-carbon-high", short: "Carbon", full: "Gemini 4 Carbon", effort: "high" },
  { raw: "gemini-4-hydrogen-high", short: "Hydrogen", full: "Gemini 4 Hydrogen", effort: "high" },
  { raw: "gemini-pro-orchestrator-neon", short: "Orchestrator (Neon)", full: "Orchestrator (Neon)", effort: null },
])("parses agy model $raw with effort $effort and never guesses its context window", ({ raw, short, full, effort }) => {
  expect(parseModelMetadata(raw)).toEqual({
    modelId: raw, modelShortName: short, modelFullName: full, effort, maxContextTokens: null,
  });
});

it("reads the effort suffix of Claude models and lets an explicit effort win over any suffix", () => {
  expect(parseModelMetadata("claude-opus-5-5-high")).toMatchObject({ modelShortName: "Opus 5.5", effort: "high" });
  expect(parseModelMetadata("claude-opus-5-5-high", "low")).toMatchObject({ modelShortName: "Opus 5.5", effort: "low" });
  expect(parseModelMetadata("gemini-4-neon-high", "max")).toMatchObject({ modelShortName: "Neon", effort: "max" });
});

it.each([
  { usedTokens: 237_000, usedPct: 23.7 },
  { usedTokens: 700_000, usedPct: 70 },
  { usedTokens: 900_000, usedPct: 90 },
  { usedTokens: 1_500_000, usedPct: 100 },
])("computes $usedTokens tokens of a full 1M window as $usedPct%", ({ usedTokens, usedPct }) => {
  const usage = computeContextUsage(usedTokens, ONE_MILLION);
  expect(usage).toEqual({ usedTokens, maxTokens: ONE_MILLION, usedPct: usage?.usedPct });
  expect(usage?.usedPct).toBeCloseTo(usedPct, 9);
});

it.each([
  [-1, 1_000], [100, 0], [100, -10], [100, 0.4], [Number.NaN, 1_000], [100, Number.POSITIVE_INFINITY],
])("returns no context usage for invalid token counts %d / %d", (usedTokens, maxTokens) => {
  expect(computeContextUsage(usedTokens, maxTokens)).toBeNull();
});

it.each([
  { usedPct: 0, level: "normal" },
  { usedPct: 69.9, level: "normal" },
  { usedPct: 70, level: "warning" },
  { usedPct: 89.9, level: "warning" },
  { usedPct: 90, level: "critical" },
  { usedPct: 100, level: "critical" },
])("classifies $usedPct% context usage as $level", ({ usedPct, level }) => {
  expect(classifyContextUsageLevel(usedPct)).toBe(level);
});

const BASE_ROLE = {
  id: "reviewer", layer: 2, displayName: "Reviewer",
  summary: "Reviews worker changes using a model from a different vendor.",
  invocation: "cli", aiProgram: "claude_code", model: "claude-opus-5-5", toolPolicy: "read_only",
} as const;

it.each(["low", "medium", "high", "xhigh", "max"])("keeps role effort %s as configured", (effort) => {
  expect(RoleEntrySchema.parse({ ...BASE_ROLE, effort }).effort).toBe(effort);
});

it.each(["ultra", "none", "", 3])("rejects role effort %j", (effort) => {
  const result = RoleEntrySchema.safeParse({ ...BASE_ROLE, effort });
  expect(result.error?.issues.map((issue) => issue.path)).toEqual([["effort"]]);
});

it("accepts telemetry in empty/fallback outputs and conversation_telemetry_updated events", () => {
  const telemetry = {
    modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5",
    effort: "high", contextUsage: { usedTokens: 100_000, maxTokens: 1_000_000, usedPct: 10 },
  } as const;
  const base = { agentId: "m1:t1", serverTime: "2026-12-19T12:00:00.000Z", conversationSeq: 2, hasPreviousSessions: false, telemetry };
  expect(GetConversationOutputSchema.safeParse({
    ...base, mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
  }).success).toBe(true);
  expect(GetConversationOutputSchema.safeParse({
    ...base, mode: "terminal_fallback", sessionId: null, isCurrentSession: true, fallbackReason: "unsupported_provider", terminalId: "m1:t1",
  }).success).toBe(true);
  const ev = ConversationEventSchema.parse({
    kind: "conversation_telemetry_updated", seq: 3, serverTime: "2026-12-19T12:00:01.000Z", agentId: "m1:t1", sessionId: null, telemetry,
  });
  expect(shouldApplyConversationEvent(ev, 2)).toEqual({ apply: true, nextSeq: 3, reload: false });
});

it("scrubs email-like text from GetAgentQuotaOutput", () => {
  const result = scrubEmailFromAgentQuotaOutput({
    agentId: AgentIdSchema.parse("m1:t1"), provider: "claude_code", status: "matched", unavailableReason: null,
    accountId: "1", slotNumber: 1, shortName: "leak@example.test", poolKey: "pool-owner@example.test",
    fiveHour: { status: "measured", usedPct: 10, resetsAt: "2026-12-19T12:00:00Z" },
    sevenDay: { status: "not_reported" }, hasHighUsage: false, dataUpdatedAt: null, stale: false, fetchedAt: "2026-12-19T12:00:00Z",
  });
  expect(result.scrubbed).toBe(true);
  expect(result.output.shortName).toBeNull();
  expect(result.output.poolKey).toBeNull();
  expect(result.scrubbedPaths).toEqual(["shortName", "poolKey"]);
});
