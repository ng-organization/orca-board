import { AgentIdSchema, AgentSummarySchema, OutboundMessageIdSchema, type AgentId, type AgentSummary } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore } from "../session/conversation-store.ts";
import { OutboundSendStore, type OutboundSendLink } from "./outbound-send-store.ts";

const CODER = AgentIdSchema.parse("m1:t1");
const HELPER = AgentIdSchema.parse("m1:t2");

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function makeLink(status: number, code: string): { readonly link: OutboundSendLink; readonly calls: string[] } {
  const calls: string[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-outbound",
    fetch: (input, init) => {
      calls.push((input instanceof Request ? input : new Request(input, init)).url);
      const body = { defined: true, status, code, message: code, data: { params: {}, retryable: status === 503, aiHint: "retry_with_backoff" } };
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    },
  });
  return { calls, link: { apiBundle, onUnauthorized: () => undefined, onVersionMismatch: () => undefined } };
}

function message(agentId: AgentId, id: string) {
  return { messageId: OutboundMessageIdSchema.parse(id), agentId, expectedStatus: "idle", text: "hello", imageIds: [] } as const;
}

it("a failure nobody watched is shown to the next view of that agent only, and keeps counting as unsent", async () => {
  const outbound = new OutboundSendStore(() => null);
  const { link } = makeLink(404, "AGENT_NOT_FOUND");
  const input = message(CODER, "msg:outbound0000001");
  outbound.enqueue(input, link);
  await vi.advanceTimersByTimeAsync(1_000);

  const coderView = createConversationStore();
  const helperView = createConversationStore();
  outbound.attachView(CODER, coderView);
  outbound.attachView(HELPER, helperView);
  expect(coderView.getSnapshot().retryingMessages).toMatchObject([{ messageId: input.messageId, status: "failed", failureCode: "AGENT_NOT_FOUND" }]);
  expect(helperView.getSnapshot().retryingMessages).toEqual([]);
  expect(outbound.hasUnsent()).toBe(true);
});

it("a detached view gets no more updates, and detaching late does not cut off the view that replaced it", () => {
  const outbound = new OutboundSendStore(() => null);
  const { link } = makeLink(503, "TERMINAL_NOT_READY");
  const oldView = createConversationStore();
  const newView = createConversationStore();
  const detachOld = outbound.attachView(CODER, oldView);
  outbound.attachView(CODER, newView);
  detachOld();
  outbound.enqueue(message(CODER, "msg:outbound0000002"), link);
  expect(oldView.getSnapshot().retryingMessages).toEqual([]);
  expect(newView.getSnapshot().retryingMessages).toHaveLength(1);
  outbound.clearAll();
});

it("sign-out stops every agent's retries and forgets the messages", async () => {
  const outbound = new OutboundSendStore(() => null);
  const { link, calls } = makeLink(503, "TERMINAL_NOT_READY");
  outbound.enqueue(message(CODER, "msg:outbound0000003"), link);
  outbound.enqueue(message(HELPER, "msg:outbound0000004"), link);
  await vi.advanceTimersByTimeAsync(500);
  expect(calls).toHaveLength(2);

  outbound.clearAll();
  expect(vi.getTimerCount()).toBe(0);
  expect(outbound.hasUnsent()).toBe(false);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toHaveLength(2);
});

it("when the agent leaves, its messages stop retrying, stay to copy while the page is open, and go when it closes", async () => {
  const outbound = new OutboundSendStore(() => null);
  const { link, calls } = makeLink(503, "TERMINAL_NOT_READY");
  const view = createConversationStore();
  const closePage = outbound.openPage(CODER);
  outbound.attachView(CODER, view);
  outbound.enqueue(message(CODER, "msg:outbound0000005"), link);
  outbound.enqueue(message(HELPER, "msg:outbound0000006"), link);

  outbound.agentLeft(CODER);
  outbound.agentLeft(HELPER);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toEqual([]);
  expect(view.getSnapshot().retryingMessages).toMatchObject([{ status: "failed", failureCode: "AGENT_NOT_FOUND" }]);
  expect(outbound.hasUnsent()).toBe(true);

  closePage();
  expect(outbound.hasUnsent()).toBe(false);
});

it("the next agent under the same id starts with nothing from the one that left", () => {
  const outbound = new OutboundSendStore(() => null);
  const { link } = makeLink(503, "TERMINAL_NOT_READY");
  const view = createConversationStore();
  outbound.openPage(CODER);
  outbound.attachView(CODER, view);
  outbound.enqueue(message(CODER, "msg:outbound0000007"), link);
  outbound.agentLeft(CODER);
  outbound.agentAppeared(CODER);
  expect(view.getSnapshot().retryingMessages).toEqual([]);
  expect(outbound.hasUnsent()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

/** The one rule for a changed agent: both keys are known and they differ. Not knowing either is never a change. */
const INSTANCE_KEYS = [undefined, "inst-old", "inst-new"] as const;
const KEY_PAIRS = INSTANCE_KEYS.flatMap((sentTo) => INSTANCE_KEYS.map((listed) => ({
  sentTo, listed, replaced: sentTo !== undefined && listed !== undefined && sentTo !== listed,
})));

function coderWith(instanceKey: string | undefined): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: "Local", projectId: "local:m1:0123456789abcdef",
    name: "Coder", roleLabel: null, parentTerminalId: null, groupLabel: null, provider: "claude_code", status: "idle", waitingKind: null,
    statusSince: "2026-12-25T10:00:00.000Z", activity: null, turnSeq: 1,
    ...(instanceKey !== undefined ? { instanceKey } : {}),
  });
}

it.each(KEY_PAIRS)("a message for $sentTo that failed is dropped on leaving the page only if the agent surely changed (listed: $listed)", async ({ sentTo, listed, replaced }) => {
  let agent = coderWith(sentTo);
  const outbound = new OutboundSendStore(() => agent);
  outbound.enqueue(message(CODER, "msg:outbound0000008"), makeLink(404, "AGENT_NOT_FOUND").link);
  await vi.advanceTimersByTimeAsync(1_000);
  agent = coderWith(listed);
  outbound.checkAgentInstances([agent]);
  outbound.openPage(CODER)();
  expect(outbound.hasUnsent()).toBe(!replaced);
});

it.each(KEY_PAIRS)("a message waiting for $sentTo keeps being sent unless the agent surely changed (listed: $listed)", async ({ sentTo, listed, replaced }) => {
  let agent = coderWith(sentTo);
  const outbound = new OutboundSendStore(() => agent);
  const { link, calls } = makeLink(503, "TERMINAL_NOT_READY");
  outbound.enqueue(message(CODER, "msg:outbound0000009"), link);
  agent = coderWith(listed);
  outbound.checkAgentInstances([agent]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(calls.length > 0).toBe(!replaced);
  expect(outbound.hasUnsent()).toBe(true);
  outbound.clearAll();
});
