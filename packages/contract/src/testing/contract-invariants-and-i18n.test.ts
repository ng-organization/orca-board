import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ALL_AI_HINT_I18N_KEYS,
  ALL_ERROR_MESSAGE_I18N_KEYS,
  AGENT_NOT_RUNNING_ERROR,
  BearerAccessSchema,
  CONVERSATION_READ_ACCESS_POLICY,
  CURSOR_SECURITY_POLICY,
  ConversationBlockSchema,
  ConversationCursorSchema,
  LIST_AGENTS_VISIBILITY_POLICY,
  OPAQUE_REF_BINDING_POLICY,
  PlainTerminalSummarySchema,
  SENDABLE_AGENT_STATUSES,
  canIdentityReadAgentConversation,
  contract,
  defineProcedure,
  deriveRemoteProjectId,
  matchesScopedCursorBinding,
  segment3Contract,
  shouldExposePlainTerminalsToIdentity,
  validateContractMetadata,
  type AnyContractRouter,
} from "../index.ts";

const TS = "2026-12-07T08:00:00Z";
const REMOTE_PROJECT_ID =
  deriveRemoteProjectId("https://github.com/ng-technology-llc/orca-board.git") ??
  "";

function extractDictionaryKeys(source: string): ReadonlySet<string> {
  return new Set(
    [...source.matchAll(/^\s*"(errors\.(?:message|hint)\.[a-z0-9_]+)"\s*:/gmu)].map(
      (match) => match[1] ?? "",
    ),
  );
}

describe("PR #103 review regression: issue 1 (i18n error/hint coverage)", () => {
  it("defines every ALL_ERROR_MESSAGE_I18N_KEYS and ALL_AI_HINT_I18N_KEYS entry in both zh-CN and en dictionaries", async () => {
    const zhPath = resolve(import.meta.dirname, "../../../i18n/zh-CN/errors.ts");
    const enPath = resolve(import.meta.dirname, "../../../i18n/en/errors.ts");
    const [zhRaw, enRaw] = await Promise.all([
      readFile(zhPath, "utf8"),
      readFile(enPath, "utf8"),
    ]);
    const zhKeys = extractDictionaryKeys(zhRaw);
    const enKeys = extractDictionaryKeys(enRaw);
    const requiredKeys = [
      ...Object.values(ALL_ERROR_MESSAGE_I18N_KEYS),
      ...Object.values(ALL_AI_HINT_I18N_KEYS),
    ];
    for (const key of requiredKeys) {
      expect(zhKeys.has(key), `missing in zh-CN: ${key}`).toBe(true);
      expect(enKeys.has(key), `missing in en: ${key}`).toBe(true);
    }
  });
});

describe("PR #103 review regression: issue 2a (conversation scope)", () => {
  it("restricts non-owner conversation reads to self_only and validates allowedRoles", () => {
    for (const proc of [
      segment3Contract.conversations.get,
      segment3Contract.conversations.listSessions,
      segment3Contract.conversations.getOutput,
    ]) {
      const desc = proc["~orpc"].route.description ?? "";
      expect(desc).not.toContain("role: bound projectId");
      expect(desc).toContain("self_only");
    }
    expect(CONVERSATION_READ_ACCESS_POLICY.forbidsCrossAgentByProjectId).toBe(true);
    expect(CONVERSATION_READ_ACCESS_POLICY.forbidsVerifierReadingWorker).toBe(true);
    const workerRole = {
      kind: "role" as const, role: "worker" as const, machineCode: "m1",
      projectId: REMOTE_PROJECT_ID, workGroupId: "m1:wg-1", issueNumber: 80,
    };
    expect(canIdentityReadAgentConversation({ kind: "owner" }, "m1:t2")).toBe(true);
    expect(canIdentityReadAgentConversation(workerRole, "m1:t1", "m1:t1")).toBe(true);
    expect(canIdentityReadAgentConversation(workerRole, "m1:t2", "m1:t1")).toBe(false);
    expect(
      canIdentityReadAgentConversation(
        { kind: "standalone_agent", machineCode: "m1", agentId: "m1:t1" },
        "m1:t2",
      ),
    ).toBe(false);
    expect(
      BearerAccessSchema.safeParse({
        auth: "bearer", allowedIdentities: ["owner"], allowedRoles: ["worker"],
      }).success,
    ).toBe(false);
  });
});

describe("PR #103 review regression: issue 2b (plain terminal visibility & sanitization)", () => {
  it("hides plain terminals from non-owners and sanitizes terminal command and title", () => {
    expect(contract.agents.list["~orpc"].route.description ?? "").toContain(
      "owner-only",
    );
    expect(LIST_AGENTS_VISIBILITY_POLICY.plainTerminalsOwnerOnly).toBe(true);
    expect(shouldExposePlainTerminalsToIdentity("owner")).toBe(true);
    expect(shouldExposePlainTerminalsToIdentity("role")).toBe(false);
    expect(shouldExposePlainTerminalsToIdentity("standalone_agent")).toBe(false);

    const badCommands = [
      "/usr/bin/zsh",
      "bash -c 'echo secret'",
      "/home/alice/bin/app",
      "node\n--eval",
      "C:\\Windows\\cmd.exe",
    ];
    for (const command of badCommands) {
      expect(
        PlainTerminalSummarySchema.safeParse({
          id: "m1:t9", machineCode: "m1", machineLabel: null,
          projectId: REMOTE_PROJECT_ID, name: "sh", title: "zsh", command, startedAt: TS,
        }).success,
      ).toBe(false);
    }
    for (const title of ["/home/alice/repo", "vim /Users/bob/.env", "bad\u0000title"]) {
      expect(
        PlainTerminalSummarySchema.safeParse({
          id: "m1:t9", machineCode: "m1", machineLabel: null,
          projectId: REMOTE_PROJECT_ID, name: "sh", title, command: "zsh", startedAt: TS,
        }).success,
      ).toBe(false);
    }
  });
});

describe("PR #103 review regression: issue 3 (signed/bound opaque cursors)", () => {
  it("rejects unsigned plain base64 cursors and unversioned cursor strings", () => {
    for (const bad of ["eyJvZmZzZXQiOjEwMjR9", "cur_123", "cur1.onlyonepart", "cur1.abc.not-hex!"]) {
      expect(ConversationCursorSchema.safeParse(bad).success).toBe(false);
    }
    expect(
      ConversationCursorSchema.safeParse("cur1.opaqueHandle1234.0123456789abcdef0123456789abcdef").success,
    ).toBe(true);
    expect(CURSOR_SECURITY_POLICY.encodesHostPath).toBe(false);
    expect(OPAQUE_REF_BINDING_POLICY.sessionId.crossAgentError).toBe("CONVERSATION_SESSION_NOT_FOUND");
    expect(OPAQUE_REF_BINDING_POLICY.outputId.crossAgentError).toBe("CONVERSATION_OUTPUT_NOT_FOUND");
    expect(OPAQUE_REF_BINDING_POLICY.imageId.crossAgentError).toBe("IMAGE_ATTACHMENT_NOT_FOUND");
    expect(
      matchesScopedCursorBinding(
        { scope: "conversation", agentId: "m1:t1", sessionId: "s1" },
        { scope: "conversation", agentId: "m1:t1", sessionId: "s1" },
      ),
    ).toBe(true);
    expect(
      matchesScopedCursorBinding(
        { scope: "conversation", agentId: "m1:t1", sessionId: "s1" },
        { scope: "conversation", agentId: "m1:t2", sessionId: "s1" },
      ),
    ).toBe(false);
    expect(
      matchesScopedCursorBinding(
        { scope: "output", agentId: "m1:t1", sessionId: "s1", outputId: "o1" },
        { scope: "output", agentId: "m1:t1", sessionId: "s1", outputId: "o2" },
      ),
    ).toBe(false);
  });
});

describe("PR #103 review regression: issue 4 (upload/interrupt statuses & validator pairing)", () => {
  it("enforces sendable status constraints on uploadImage, exited-agent error on interrupt, and validator pairing", () => {
    expect(segment3Contract.agents.uploadImage["~orpc"].meta.allowedAgentStatuses).toEqual(
      SENDABLE_AGENT_STATUSES,
    );
    expect("AGENT_STATUS_NOT_SENDABLE" in segment3Contract.agents.uploadImage["~orpc"].errorMap).toBe(true);
    expect("TERMINAL_NOT_READY" in segment3Contract.agents.uploadImage["~orpc"].errorMap).toBe(true);
    expect("AGENT_NOT_RUNNING" in segment3Contract.agents.interrupt["~orpc"].errorMap).toBe(true);
    expect(
      AGENT_NOT_RUNNING_ERROR.AGENT_NOT_RUNNING.data.safeParse({
        params: { agentId: "m1:t1", currentStatus: "error" },
        retryable: false,
        aiHint: "verify_agent_status",
      }).success,
    ).toBe(true);

    const missingPairedError: AnyContractRouter = {
      sendWithoutErr: defineProcedure({
        method: "POST",
        path: "/send-no-err",
        summary: "Missing error",
        description: "Declares allowedAgentStatuses without AGENT_STATUS_NOT_SENDABLE",
        tags: ["agents"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
        allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
      }).output(z.strictObject({})),
    };
    expect(
      validateContractMetadata(missingPairedError).some((v) =>
        v.message.includes("AGENT_STATUS_NOT_SENDABLE"),
      ),
    ).toBe(true);

    const nonSendableStatus: AnyContractRouter = {
      badWaiting: defineProcedure({
        method: "POST",
        path: "/bad-waiting",
        summary: "Bad waiting",
        description: "Allows waiting status",
        tags: ["agents"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
        allowedAgentStatuses: ["working", "waiting"],
      }).output(z.strictObject({})),
    };
    expect(
      validateContractMetadata(nonSendableStatus).some((v) =>
        v.message.includes("SENDABLE_AGENT_STATUSES"),
      ),
    ).toBe(true);
  });
});

describe("PR #103 review regression: issue 5 (fileDiff/message truncation, preview bounds, path scrubbing)", () => {
  it("supports truncated fileDiff and message outputId, bounds outputPreview, and rejects unsanitized paths", () => {
    expect(
      ConversationBlockSchema.safeParse({
        kind: "tool_call", id: "blk-1", sessionId: "s1", timestamp: TS,
        toolCallId: "t1", toolName: "Edit", status: "succeeded", summary: "a.ts",
        inputPreview: "edit", inputTruncated: false, inputOutputId: null,
        fileDiff: { path: "src/a.ts", before: "a", after: "b", truncated: true, outputId: "out-diff-1" },
        outputPreview: "ok", outputTruncated: false, outputTotalBytes: 2, outputId: null,
      }).success,
    ).toBe(true);

    expect(
      ConversationBlockSchema.safeParse({
        kind: "owner_message", id: "blk-2", sessionId: "s1", timestamp: TS,
        text: "long prompt...", imageCount: 0, truncated: true, outputId: "out-msg-1",
      }).success,
    ).toBe(true);

    expect(
      ConversationBlockSchema.safeParse({
        kind: "assistant_reply", id: "blk-3", sessionId: "s1", timestamp: TS,
        text: "long reply...", isError: false, truncated: true, outputId: "out-reply-1",
      }).success,
    ).toBe(true);

    expect(
      ConversationBlockSchema.safeParse({
        kind: "tool_call", id: "blk-4", sessionId: "s1", timestamp: TS,
        toolCallId: "t2", toolName: "Bash", status: "succeeded", summary: "run",
        inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null,
        outputPreview: "x".repeat(20_000), outputTruncated: false, outputTotalBytes: 20_000, outputId: null,
      }).success,
    ).toBe(false);

    for (const badPath of ["src/\u0000a.ts", "/home/alice/repo/a.ts", "/Users/bob/a.ts", "/root/.ssh/id", "C:\\Users\\alice\\a.ts"]) {
      expect(
        ConversationBlockSchema.safeParse({
          kind: "tool_call", id: "blk-5", sessionId: "s1", timestamp: TS,
          toolCallId: "t3", toolName: "Edit", status: "succeeded", summary: "edit",
          inputPreview: null, inputTruncated: false, inputOutputId: null,
          fileDiff: { path: badPath, before: "a", after: "b", truncated: false, outputId: null },
          outputPreview: "ok", outputTruncated: false, outputTotalBytes: 2, outputId: null,
        }).success,
      ).toBe(false);
    }
  });
});
