import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  ALL_AI_HINT_CODES,
  ALL_ERROR_CODES,
  ALL_SEGMENT5_EVENT_KINDS,
  AnswerQuestionInputSchema,
  AskUserAnswerEntrySchema,
  ClaudePermissionHookOutputSchema,
  LaunchAgentInputSchema,
  PendingQuestionSchema,
  QUESTION_CANCEL_REASONS,
  QUESTION_KINDS,
  QUESTION_SOURCES,
  QUESTION_STATUSES,
  RegisterQuestionInputSchema,
  SEGMENT5_COMMON_SCHEMAS,
  SEGMENT5_CONTRACT_VERSION,
  SEGMENT5_EVENT_KINDS,
  WaitQuestionInputSchema,
  WaitQuestionOutputSchema,
  computeContractVersion,
  contract,
  listContractProcedures,
  segment3Contract,
  segment5Contract,
  shouldApplySegment5BoardEvent,
  validateContractMetadata,
  type AnyContractRouter,
} from "../index.ts";

it("exports all 6 Segment 5 procedures with explicit caller access, scopes, and AI CLI flags", () => {
  expect(listContractProcedures(segment5Contract).map((e) => e.keyPath)).toEqual([
    "agents.launch",
    "questions.answer",
    "questions.cancel",
    "questions.list",
    "questions.register",
    "questions.wait",
  ]);
  expect(SEGMENT5_CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
  expect(validateContractMetadata(segment5Contract)).toEqual([]);
  expect(Object.keys(SEGMENT5_COMMON_SCHEMAS).length).toBeGreaterThanOrEqual(18);

  for (const hookOrRoleProc of [
    segment5Contract.questions.register,
    segment5Contract.questions.wait,
    segment5Contract.questions.cancel,
  ]) {
    expect(hookOrRoleProc["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["role", "standalone_agent"] },
      scope: { role: "bound_project", standaloneAgent: "self_only" },
      cli: { exposeToAiCli: true },
    });
  }

  for (const ownerOnlyProc of [
    segment5Contract.questions.list,
    segment5Contract.questions.answer,
    segment5Contract.agents.launch,
  ]) {
    expect(ownerOnlyProc["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
    });
  }
});

it("validates combined Segments 1+2+3+5 router metadata", () => {
  const combinedRouter: AnyContractRouter = {
    ...contract,
    agents: {
      ...contract.agents,
      ...segment3Contract.agents,
      ...segment5Contract.agents,
    },
    conversations: segment3Contract.conversations,
    terminals: segment3Contract.terminals,
    questions: segment5Contract.questions,
  };
  expect(validateContractMetadata(combinedRouter)).toEqual([]);
  expect(computeContractVersion(combinedRouter)).toMatch(/^v1-[0-9a-f]{16}$/u);
});

it("accepts valid hook and observed approvals while rejecting login screen leaks or answerable logins", () => {
  const base = {
    agentName: "claude-1",
    provider: "claude_code" as const,
    machineCode: "m1",
    machineLabel: null,
    projectId: "local:m1:0123456789abcdef",
    projectName: "demo",
    isWorkerRole: false,
    askedAt: "2026-12-07T06:00:00.000Z",
  };
  const validApproval = PendingQuestionSchema.safeParse({
    ...base,
    id: "q:0194b8c2a1f04e7b",
    questionNumber: 1,
    source: "hook",
    answerableOnBoard: true,
    kind: "approval",
    agentId: "m1:t1",
    approval: {
      toolName: "Bash",
      summary: "Run ls",
      command: "ls -la",
      inputPreview: "{\"command\":\"ls -la\"}",
      suggestions: [],
    },
  });
  expect(validApproval.success).toBe(true);

  const loginWithScreen = PendingQuestionSchema.safeParse({
    ...base,
    id: "q:0194b8c2a1f04e7c",
    questionNumber: 2,
    source: "observed",
    answerableOnBoard: false,
    kind: "login",
    agentId: "m1:t2",
    login: { scope: "agent", reason: "Re-authenticate" },
    observedFallbackScreen: "https://example.invalid/login?token=secret",
  });
  expect(loginWithScreen.success).toBe(false);
});

it("accepts answerable observed questions bound to an agent while rejecting answerable logins or orphan observed items", () => {
  const base = {
    agentName: "claude-1",
    provider: "claude_code" as const,
    machineCode: "m1",
    machineLabel: null,
    projectId: "local:m1:0123456789abcdef",
    projectName: "demo",
    isWorkerRole: false,
    askedAt: "2026-12-07T06:00:00.000Z",
  };
  const answerableLogin = PendingQuestionSchema.safeParse({
    ...base,
    id: "q:login_m1_t2",
    questionNumber: 3,
    source: "observed",
    answerableOnBoard: true,
    kind: "login",
    agentId: "m1:t2",
    login: { scope: "agent", reason: "Re-authenticate" },
  });
  expect(answerableLogin.success).toBe(false);

  const observedAnswerable = PendingQuestionSchema.safeParse({
    ...base,
    id: "q:obs_m1_t3",
    questionNumber: 4,
    source: "observed",
    answerableOnBoard: true,
    kind: "approval",
    agentId: "m1:t3",
    approval: { toolName: "Bash", summary: null, command: "pwd", inputPreview: null, suggestions: [] },
  });
  expect(observedAnswerable.success).toBe(true);

  const observedAnswerableWithoutAgent = PendingQuestionSchema.safeParse({
    ...base,
    id: "q:obs_orphan",
    questionNumber: 5,
    source: "observed",
    answerableOnBoard: true,
    kind: "approval",
    agentId: null,
    approval: { toolName: "Bash", summary: null, command: "pwd", inputPreview: null, suggestions: [] },
  });
  expect(observedAnswerableWithoutAgent.success).toBe(false);
});

it("validates register, wait, answer, hook output, and launch schemas", () => {
  expect(
    AskUserAnswerEntrySchema.safeParse({ question: "Pick one?", selectedLabels: [] }).success,
  ).toBe(false);
  expect(RegisterQuestionInputSchema.safeParse({ kind: "ask_user" }).success).toBe(false);
  expect(WaitQuestionInputSchema.parse({ questionId: "q:0194b8c2a1f04e7b" }).timeoutSeconds).toBe(25);
  expect(
    WaitQuestionOutputSchema.safeParse({
      status: "pending",
      questionId: "q:0194b8c2a1f04e7b",
      serverTime: "2026-12-07T06:00:05.000Z",
    }).success,
  ).toBe(true);
  expect(
    AnswerQuestionInputSchema.safeParse({
      questionId: "q:0194b8c2a1f04e7b",
      answer: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] },
    }).success,
  ).toBe(true);
  expect(
    ClaudePermissionHookOutputSchema.safeParse({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: { questions: [{ question: "Color?" }], answers: { "Color?": "Blue" } },
        },
      },
    }).success,
  ).toBe(true);
  expect(
    LaunchAgentInputSchema.safeParse({
      provider: "claude_code",
      args: ["--permission-mode", "default"],
    }).success,
  ).toBe(true);
});

it("handles ephemeral questions_changed SSE events without advancing durable seq", () => {
  const event = {
    kind: "questions_changed" as const,
    seq: 5,
    serverTime: "2026-12-07T06:00:05.000Z",
    pendingCount: 2,
    changeKind: "registered" as const,
    questionId: "q:0194b8c2a1f04e7b",
  };
  expect(shouldApplySegment5BoardEvent(event, null)).toEqual({
    apply: false,
    nextDurableSeq: null,
    resync: true,
  });
  expect(shouldApplySegment5BoardEvent(event, 5)).toEqual({
    apply: true,
    nextDurableSeq: 5,
    resync: false,
  });
  expect(shouldApplySegment5BoardEvent(event, 6)).toEqual({
    apply: false,
    nextDurableSeq: 6,
    resync: false,
  });
  expect(shouldApplySegment5BoardEvent(event, 4)).toEqual({
    apply: false,
    nextDurableSeq: 4,
    resync: true,
  });
});

it("avoids all GLOSSARY.md forbidden terms across Segment 5 enums, paths, and error codes", async () => {
  const glossaryPath = resolve(import.meta.dirname, "../../../../GLOSSARY.md");
  const raw = await readFile(glossaryPath, "utf8");
  const avoidTerms = new Set(
    [...raw.matchAll(/^_别说_：(.+)$/gmu)].flatMap((m) =>
      (m[1] ?? "")
        .split(/[、，,]/u)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => /^[a-z0-9_-]+$/u.test(item)),
    ),
  );
  const tokens = [
    ...QUESTION_SOURCES,
    ...QUESTION_KINDS,
    ...QUESTION_STATUSES,
    ...QUESTION_CANCEL_REASONS,
    ...SEGMENT5_EVENT_KINDS,
    ...ALL_SEGMENT5_EVENT_KINDS,
    ...ALL_ERROR_CODES,
    ...ALL_AI_HINT_CODES,
    ...listContractProcedures(segment5Contract).flatMap((entry) => [
      ...entry.keyPath.split("."),
      ...(entry.procedure["~orpc"].route.path ?? "").split("/"),
      ...(entry.procedure["~orpc"].route.tags ?? []),
    ]),
  ]
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    expect(avoidTerms.has(token)).toBe(false);
  }
});
