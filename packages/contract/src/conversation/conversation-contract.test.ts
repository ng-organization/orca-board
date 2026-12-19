import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ALL_AI_HINT_CODES,
  ALL_ERROR_CODES,
  ALL_EVENT_KINDS,
  CONVERSATION_BLOCK_KINDS,
  CONVERSATION_EVENT_KINDS,
  CONVERSATION_FALLBACK_REASONS,
  CONVERSATION_RESET_REASONS,
  DIVIDER_REASONS,
  INTERRUPT_OUTCOMES,
  MAX_IMAGE_UPLOAD_BYTES,
  MESSAGE_DELIVERY_STATES,
  SEGMENT3_COMMON_SCHEMAS,
  SEGMENT3_CONTRACT_VERSION,
  SENDABLE_AGENT_STATUSES,
  TERMINAL_SCREEN_INCOMPLETE_REASONS,
  TERMINAL_SCREEN_STREAM_EVENT_KINDS,
  TOOL_CALL_STATUSES,
  UploadAgentImageInputSchema,
  baseProcedure,
  computeContractVersion,
  contract,
  listContractProcedures,
  segment3Contract,
  validateContractMetadata,
  type AnyContractRouter,
} from "../index.ts";

describe("Segment 3 sub-contract procedures and access rules", () => {
  it("exports all 11 Segment 3 procedures with explicit caller access, CLI flags, and sendable status policy", () => {
    expect(listContractProcedures(segment3Contract).map((e) => e.keyPath)).toEqual([
      "agents.interrupt",
      "agents.sendMessage",
      "agents.uploadImage",
      "conversations.get",
      "conversations.getOutput",
      "conversations.listSessions",
      "conversations.subscribe",
      "terminals.readScreen",
      "terminals.resizeScreen",
      "terminals.sendScreenInput",
      "terminals.watchScreen",
    ]);
    expect(SEGMENT3_CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
    expect(validateContractMetadata(segment3Contract)).toEqual([]);
    expect(Object.keys(SEGMENT3_COMMON_SCHEMAS).length).toBeGreaterThanOrEqual(17);

    expect(segment3Contract.agents.sendMessage["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
      allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
    });
    expect(segment3Contract.agents.uploadImage["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
      allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
    });
    for (const ownerOnlyProc of [
      segment3Contract.agents.interrupt,
      segment3Contract.conversations.subscribe,
      segment3Contract.terminals.readScreen,
      segment3Contract.terminals.resizeScreen,
      segment3Contract.terminals.sendScreenInput,
      segment3Contract.terminals.watchScreen,
    ]) {
      expect(ownerOnlyProc["~orpc"].meta).toEqual({
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
      });
    }
    for (const aiReadableProc of [
      segment3Contract.conversations.get,
      segment3Contract.conversations.listSessions,
      segment3Contract.conversations.getOutput,
    ]) {
      expect(aiReadableProc["~orpc"].meta).toEqual({
        access: {
          auth: "bearer",
          allowedIdentities: ["owner", "role", "standalone_agent"],
        },
        scope: { owner: "all", role: "self_only", standaloneAgent: "self_only" },
        cli: { exposeToAiCli: true },
      });
    }
  });
});

describe("Segment 3 combined router, metadata validation, and JSON schema", () => {
  it("validates combined Segments 1+2+3 router, rejects bad allowedAgentStatuses, and emits file schema bounds", () => {
    const combinedTargetRouter: AnyContractRouter = {
      ...contract,
      agents: { ...contract.agents, ...segment3Contract.agents },
      conversations: segment3Contract.conversations,
      terminals: segment3Contract.terminals,
    };
    expect(validateContractMetadata(combinedTargetRouter)).toEqual([]);
    expect(computeContractVersion(combinedTargetRouter)).toMatch(/^v1-[0-9a-f]{16}$/u);

    const invalidStatusRouter: AnyContractRouter = {
      badStatuses: baseProcedure
        .meta({
          access: { auth: "bearer", allowedIdentities: ["owner"] },
          cli: { exposeToAiCli: false },
          allowedAgentStatuses: ["working", "working"],
        })
        .route({ method: "POST", path: "/bad-statuses" })
        .output(z.strictObject({})),
    };
    expect(
      validateContractMetadata(invalidStatusRouter).some((v) =>
        v.message.includes("allowedAgentStatuses"),
      ),
    ).toBe(true);

    const raw = JSON.stringify(
      z.toJSONSchema(UploadAgentImageInputSchema, { unrepresentable: "any" }),
    );
    expect(raw).toContain(`"maxLength":${String(MAX_IMAGE_UPLOAD_BYTES)}`);
    expect(raw).toContain("image/png");
    expect(raw).toContain("image/jpeg");
    expect(raw).toContain("image/webp");
    expect(raw).toContain("image/gif");
  });
});

describe("Segment 3 GLOSSARY.md alignment", () => {
  it("avoids all GLOSSARY.md forbidden terms across Segment 3 enums, paths, and error codes", async () => {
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
      ...ALL_EVENT_KINDS,
      ...CONVERSATION_BLOCK_KINDS,
      ...TOOL_CALL_STATUSES,
      ...DIVIDER_REASONS,
      ...MESSAGE_DELIVERY_STATES,
      ...CONVERSATION_FALLBACK_REASONS,
      ...CONVERSATION_RESET_REASONS,
      ...CONVERSATION_EVENT_KINDS,
      ...INTERRUPT_OUTCOMES,
      ...TERMINAL_SCREEN_INCOMPLETE_REASONS,
      ...TERMINAL_SCREEN_STREAM_EVENT_KINDS,
      ...ALL_ERROR_CODES,
      ...ALL_AI_HINT_CODES,
      ...listContractProcedures(segment3Contract).flatMap((entry) => [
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
});
