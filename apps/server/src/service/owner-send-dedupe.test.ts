import { AgentIdSchema, OutboundMessageIdSchema, type OutboundMessageId, type SendAgentMessageOutput } from "@orca-board/contract";
import { describe, expect, it, vi } from "vitest";
import { OwnerSendDedupeStore, type OwnerSendResult } from "./owner-send-dedupe.ts";

const AGENT_A = AgentIdSchema.parse("m1:t1");
const AGENT_B = AgentIdSchema.parse("m1:t2");
const MSG_1 = OutboundMessageIdSchema.parse("msg:dedupe00000001");
const MSG_2 = OutboundMessageIdSchema.parse("msg:dedupe00000002");

function makeSuccess(agentId: typeof AGENT_A, messageId: OutboundMessageId, sentAt: string): OwnerSendResult {
  const output: SendAgentMessageOutput = {
    messageId,
    agentId,
    deliveryState: "delivered",
    deliveryTracking: "tracked",
    sentAt,
    imageCount: 0,
  };
  return { ok: true, output };
}

describe("OwnerSendDedupeStore", () => {
  it("replays cached success for duplicate (agentId, messageId) and isolates by agentId/messageId", async () => {
    const store = new OwnerSendDedupeStore({ now: () => new Date("2026-12-20T10:00:00.000Z") });
    const execA1 = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:00.000Z")));
    const execA1Again = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:05.000Z")));
    const execA2 = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_2, "2026-12-20T10:00:06.000Z")));
    const execB1 = vi.fn(() => Promise.resolve(makeSuccess(AGENT_B, MSG_1, "2026-12-20T10:00:07.000Z")));

    const first = await store.run(AGENT_A, MSG_1, execA1);
    const replay = await store.run(AGENT_A, MSG_1, execA1Again);
    const otherMsg = await store.run(AGENT_A, MSG_2, execA2);
    const otherAgent = await store.run(AGENT_B, MSG_1, execB1);

    expect(replay).toEqual(first);
    expect(execA1).toHaveBeenCalledTimes(1);
    expect(execA1Again).not.toHaveBeenCalled();
    expect(execA2).toHaveBeenCalledTimes(1);
    expect(execB1).toHaveBeenCalledTimes(1);
    expect(otherMsg.ok && otherMsg.output.messageId).toBe(MSG_2);
    expect(otherAgent.ok && otherAgent.output.agentId).toBe(AGENT_B);
  });

  it("coalesces concurrent in-flight calls and does not cache failures", async () => {
    const store = new OwnerSendDedupeStore({ now: () => new Date("2026-12-20T10:00:00.000Z") });
    let resolveFirst: (res: OwnerSendResult) => void = () => undefined;
    const inflightExec = vi.fn(
      () => new Promise<OwnerSendResult>((resolve) => { resolveFirst = resolve; }),
    );
    const p1 = store.run(AGENT_A, MSG_1, inflightExec);
    const p2 = store.run(AGENT_A, MSG_1, vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:09.000Z"))));
    resolveFirst({ ok: false, code: "TERMINAL_NOT_READY", agentId: AGENT_A, retryAfterMs: 1_000 });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: false, code: "TERMINAL_NOT_READY", agentId: AGENT_A, retryAfterMs: 1_000 });
    expect(r2).toEqual(r1);
    expect(inflightExec).toHaveBeenCalledTimes(1);

    const retryExec = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:02.000Z")));
    const r3 = await store.run(AGENT_A, MSG_1, retryExec);
    expect(r3.ok).toBe(true);
    expect(retryExec).toHaveBeenCalledTimes(1);
  });

  it("evicts expired entries, enforces maxEntries, and clears removed agents", async () => {
    let nowMs = Date.parse("2026-12-20T10:00:00.000Z");
    const store = new OwnerSendDedupeStore({ now: () => new Date(nowMs), ttlMs: 1_000, maxEntries: 2 });
    const msg3 = OutboundMessageIdSchema.parse("msg:dedupe00000003");

    await store.run(AGENT_A, MSG_1, () => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:00.000Z")));
    await store.run(AGENT_A, MSG_2, () => Promise.resolve(makeSuccess(AGENT_A, MSG_2, "2026-12-20T10:00:00.000Z")));
    await store.run(AGENT_B, msg3, () => Promise.resolve(makeSuccess(AGENT_B, msg3, "2026-12-20T10:00:00.000Z")));

    // MSG_1 was evicted by maxEntries=2
    const reExec1 = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:00.500Z")));
    await store.run(AGENT_A, MSG_1, reExec1);
    expect(reExec1).toHaveBeenCalledTimes(1);

    // deleteForAgent clears AGENT_A only
    store.deleteForAgent(AGENT_A);
    const reExecA = vi.fn(() => Promise.resolve(makeSuccess(AGENT_A, MSG_1, "2026-12-20T10:00:00.600Z")));
    const reExecB = vi.fn(() => Promise.resolve(makeSuccess(AGENT_B, msg3, "2026-12-20T10:00:00.600Z")));
    await store.run(AGENT_A, MSG_1, reExecA);
    await store.run(AGENT_B, msg3, reExecB);
    expect(reExecA).toHaveBeenCalledTimes(1);
    expect(reExecB).not.toHaveBeenCalled();

    // TTL expiration clears AGENT_B entry
    nowMs += 2_000;
    const reExecBExpired = vi.fn(() => Promise.resolve(makeSuccess(AGENT_B, msg3, "2026-12-20T10:00:02.000Z")));
    await store.run(AGENT_B, msg3, reExecBExpired);
    expect(reExecBExpired).toHaveBeenCalledTimes(1);
  });
});
