import { AiProgramEntrySchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  createTargetModelChecker,
  evaluateVendorDifference,
} from "./work-group-model-check.ts";

const AGY = AiProgramEntrySchema.parse({
  id: "agy",
  mode: "cli",
  adapter: "builtin:agy",
  modelCheckCommand: ["agy", "models", "--plain"],
  modelVendorRules: { gemini: "google", claude: "anthropic" },
});
const CLAUDE = AiProgramEntrySchema.parse({
  id: "claude_code",
  mode: "cli",
  adapter: "builtin:claude_code",
  modelCheckCommand: ["claude", "models"],
  modelVendorRules: { claude: "anthropic" },
});

function makeReply(stdout: string, code = 0, stderr = ""): HerdrExecResult {
  return fakeHcExecResult({ stdout, code, stderr });
}

describe("work-group-model-check vendor edge cases (#819)", () => {
  it("rejects when model vendor cannot be resolved for role or peer", () => {
    const unknownRole = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "agy", model: "mystery-1", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" }],
      programs: [AGY, CLAUDE],
      availableVendors: ["anthropic", "google"],
    });
    expect(unknownRole).toMatchObject({ ok: false, reason: "unknown_model_vendor" });

    const unknownPeer = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "agy", model: "gemini-3-pro", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "unknown-x" }],
      programs: [AGY, CLAUDE],
      availableVendors: ["anthropic", "google"],
    });
    expect(unknownPeer).toMatchObject({ ok: false, reason: "unknown_model_vendor" });
  });

  it("rejects when role or peer references an unknown AI program", () => {
    const unknownRoleProgram = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "missing", model: "gemini-3-pro", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" }],
      programs: [AGY, CLAUDE],
      availableVendors: ["anthropic", "google"],
    });
    expect(unknownRoleProgram).toMatchObject({ ok: false, reason: "unknown_ai_program" });

    const unknownPeerProgram = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "agy", model: "gemini-3-pro", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "missing", model: "claude-sonnet-4-6" }],
      programs: [AGY, CLAUDE],
      availableVendors: ["anthropic", "google"],
    });
    expect(unknownPeerProgram).toMatchObject({ ok: false, reason: "unknown_ai_program" });
  });

  it("passes without degradation when mustDifferVendorFrom is empty or has no matching peer", () => {
    expect(
      evaluateVendorDifference({
        role: { id: "reviewer", aiProgram: "agy", model: "gemini-3-pro", mustDifferVendorFrom: [] },
        peers: [{ roleId: "worker", aiProgram: "agy", model: "gemini-3-pro" }],
        programs: [AGY],
        availableVendors: ["google"],
      }),
    ).toEqual({ ok: true, degradedToSameVendor: false });

    expect(
      evaluateVendorDifference({
        role: { id: "reviewer", aiProgram: "agy", model: "gemini-3-pro", mustDifferVendorFrom: ["worker"] },
        peers: [{ roleId: "dispatcher", aiProgram: "agy", model: "gemini-3-pro" }],
        programs: [AGY],
        availableVendors: ["google"],
      }),
    ).toEqual({ ok: true, degradedToSameVendor: false });
  });

  it("treats models differing only in case or whitespace as same_model_conflict", () => {
    const res = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "claude_code", model: " Claude-Sonnet-4-6 ", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" }],
      programs: [CLAUDE], availableVendors: ["anthropic"],
    });
    expect(res).toMatchObject({ ok: false, reason: "same_model_conflict" });
  });
});

describe("work-group-model-check single-vendor and cache edge cases (#819)", () => {
  it("refuses silent degradation when availableVendors is empty and checks all matching peers", () => {
    const noVendors = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "claude_code", model: "claude-opus-4-6", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" }],
      programs: [CLAUDE],
      availableVendors: [],
    });
    expect(noVendors).toMatchObject({ ok: false, reason: "same_vendor_conflict" });

    const secondPeerSameModel = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "claude_code", model: "claude-opus-4-6", mustDifferVendorFrom: ["worker", "verifier"] },
      peers: [
        { roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" },
        { roleId: "verifier", aiProgram: "claude_code", model: "claude-opus-4-6" },
      ],
      programs: [CLAUDE],
      availableVendors: [" Anthropic "],
    });
    expect(secondPeerSameModel).toMatchObject({ ok: false, reason: "same_model_conflict" });

    const normalizedSingleVendor = evaluateVendorDifference({
      role: { id: "reviewer", aiProgram: "claude_code", model: "claude-opus-4-6", mustDifferVendorFrom: ["worker"] },
      peers: [{ roleId: "worker", aiProgram: "claude_code", model: "claude-sonnet-4-6" }],
      programs: [CLAUDE],
      availableVendors: [" Anthropic "],
    });
    expect(normalizedSingleVendor).toMatchObject({ ok: true, degradedToSameVendor: true });
    expect(normalizedSingleVendor.ok ? normalizedSingleVendor.warning : "").toContain("anthropic");
  });

  it("refreshes cache for uncached model, rejects whitespace mismatch, and keys by command argv", async () => {
    let now = 0;
    const calls: RemoteExecParams[] = [];
    let response = makeReply("gemini-3-pro\n");
    const checker = createTargetModelChecker({
      client: {
        execOnMachine: (p) => {
          calls.push(p);
          return Promise.resolve(response);
        },
      },
      now: () => now,
      ttlMs: 30_000,
    });

    expect(await checker.check({ machine: "devbox", program: AGY, model: "gemini-3-pro" })).toEqual({ ok: true, verified: true });
    response = makeReply("gemini-3-pro\ngemini-3-flash\n");
    expect(await checker.check({ machine: "devbox", program: AGY, model: "gemini-3-flash" })).toEqual({ ok: true, verified: true });
    expect(await checker.check({ machine: "devbox", program: AGY, model: "gemini-3-pro " })).toMatchObject({ ok: false, reason: "model_not_available" });

    const agyAlt = AiProgramEntrySchema.parse({ ...AGY, modelCheckCommand: ["agy", "models", "--alt"] });
    now = 1_000;
    expect(await checker.check({ machine: "devbox", program: agyAlt, model: "gemini-3-pro" })).toEqual({ ok: true, verified: true });
    expect(calls).toHaveLength(4);

    response = makeReply("", 2, "");
    const exitEmptyStderr = await checker.check({ machine: "devbox", program: AGY, model: "missing-model" });
    expect(exitEmptyStderr).toMatchObject({ ok: false, reason: "model_check_failed" });
    expect(exitEmptyStderr.ok ? "" : exitEmptyStderr.message).toContain("exit");
    expect(exitEmptyStderr.ok ? "" : exitEmptyStderr.message).toContain("devbox");
    expect(exitEmptyStderr.ok ? "" : exitEmptyStderr.message).toContain("agy");
    expect(exitEmptyStderr.ok ? "" : exitEmptyStderr.message).toContain("missing-model");
  });
});
