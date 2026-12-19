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
  CONTRACT_COMMON_SCHEMAS,
  CONTRACT_VERSION,
  DIVIDER_REASONS,
  INTERRUPT_OUTCOMES,
  MAX_IMAGE_UPLOAD_BYTES,
  MESSAGE_DELIVERY_STATES,
  SENDABLE_AGENT_STATUSES,
  TERMINAL_SCREEN_INCOMPLETE_REASONS,
  TERMINAL_SCREEN_STREAM_EVENT_KINDS,
  TOOL_CALL_STATUSES,
  UploadAgentImageInputSchema,
  baseProcedure,
  contract,
  listContractProcedures,
  validateContractMetadata,
  type AnyContractRouter,
} from "../index.ts";

describe("Segment 3 procedures and access rules in unified contract", () => {
  it("includes all 11 Segment 3 procedures with explicit caller access, CLI flags, and sendable status policy", () => {
    expect(listContractProcedures(contract).map((e) => e.keyPath)).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
    expect(validateContractMetadata(contract)).toEqual([]);
    expect(Object.keys(CONTRACT_COMMON_SCHEMAS).length).toBeGreaterThanOrEqual(40);

    expect(contract.agents.sendMessage["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
      allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
    });
    expect(contract.agents.uploadImage["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
      allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
    });
    for (const ownerOnlyProc of [
      contract.agents.interrupt,
      contract.conversations.subscribe,
      contract.terminals.readScreen,
      contract.terminals.resizeScreen,
      contract.terminals.sendScreenInput,
      contract.terminals.watchScreen,
    ]) {
      expect(ownerOnlyProc["~orpc"].meta).toEqual({
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
      });
    }
    for (const scopedReadProc of [
      contract.conversations.get,
      contract.conversations.listSessions,
      contract.conversations.getOutput,
    ]) {
      expect(scopedReadProc["~orpc"].meta).toEqual({
        access: {
          auth: "bearer",
          allowedIdentities: ["owner", "role", "standalone_agent"],
        },
        scope: { owner: "all", role: "self_only", standaloneAgent: "self_only" },
        cli: { exposeToAiCli: false },
      });
    }
  });
});

describe("Segment 3 metadata validation and JSON schema", () => {
  it("rejects bad allowedAgentStatuses and emits file schema bounds", () => {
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
      ...listContractProcedures(contract).flatMap((entry) => [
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
