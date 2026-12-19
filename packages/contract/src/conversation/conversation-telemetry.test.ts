import { expect, it } from "vitest";
import {
  AgentIdSchema,
  CONTEXT_CRITICAL_THRESHOLD_PCT,
  CONTEXT_WARNING_THRESHOLD_PCT,
  ConversationEventSchema,
  GetConversationOutputSchema,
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

it("parses Claude 4.x and 5.x families with case-insensitivity, date suffixes, and [1m] overrides", () => {
  expect(parseModelMetadata("CLAUDE-SONNET-4-5")).toMatchObject({
    modelShortName: "Sonnet 4.5", modelFullName: "Claude Sonnet 4.5", maxContextTokens: 200_000,
  });
  expect(parseModelMetadata("claude-sonnet-4-5[1m]")).toMatchObject({
    modelShortName: "Sonnet 4.5", modelFullName: "Claude Sonnet 4.5", maxContextTokens: 1_000_000,
  });
  expect(parseModelMetadata("claude-haiku-5-5")).toMatchObject({
    modelShortName: "Haiku 5.5", modelFullName: "Claude Haiku 5.5", maxContextTokens: 1_000_000,
  });
  expect(parseModelMetadata("claude-fable-5-2")).toMatchObject({
    modelShortName: "Fable 5.2", modelFullName: "Claude Fable 5.2", maxContextTokens: 1_000_000,
  });
  expect(parseModelMetadata("claude-mythos-5-1")).toMatchObject({
    modelShortName: "Mythos 5.1", modelFullName: "Claude Mythos 5.1", maxContextTokens: 1_000_000,
  });
  expect(parseModelMetadata("claude-sonnet-4-6-20260101")).toMatchObject({
    modelShortName: "Sonnet 4.6", modelFullName: "Claude Sonnet 4.6", maxContextTokens: 1_000_000,
  });
  expect(parseModelMetadata("claude-haiku-4-5")).toMatchObject({
    modelShortName: "Haiku 4.5", modelFullName: "Claude Haiku 4.5", maxContextTokens: 200_000,
  });
  expect(parseModelMetadata("claude-opus-4")).toMatchObject({
    modelShortName: "Opus 4", modelFullName: "Claude Opus 4", maxContextTokens: 200_000,
  });
});

it("validates computeContextUsage and threshold constants", () => {
  expect(CONTEXT_WARNING_THRESHOLD_PCT).toBe(70);
  expect(CONTEXT_CRITICAL_THRESHOLD_PCT).toBe(90);
  expect(computeContextUsage(-1, 1000)).toBeNull();
  expect(computeContextUsage(100, 0)).toBeNull();
  expect(computeContextUsage(100, -10)).toBeNull();
  expect(computeContextUsage(Number.NaN, 1000)).toBeNull();
  expect(computeContextUsage(100, Number.POSITIVE_INFINITY)).toBeNull();
  expect(computeContextUsage(1_500_000, 1_000_000)).toEqual({
    usedTokens: 1_500_000, maxTokens: 1_000_000, usedPct: 100,
  });
  expect(classifyContextUsageLevel(0)).toBe("normal");
  expect(classifyContextUsageLevel(70)).toBe("warning");
  expect(classifyContextUsageLevel(90)).toBe("critical");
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
