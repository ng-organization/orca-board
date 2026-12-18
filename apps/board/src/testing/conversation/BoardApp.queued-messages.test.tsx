// @vitest-environment happy-dom
import {
  ConversationEventSchema,
  OutboundMessageIdSchema,
  Segment3BoardEventSchema,
  type ConversationBlock,
  type ConversationEvent,
  type QueuedConversationMessage,
  type Segment3BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { createOwnerSendClient } from "../../conversation/composer/owner-send-client.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { QueueStream, createMemoryStorage } from "./board-conversation-test-fixture.ts";

const SESSION_ID = "sess-610-queue";
const AGENT_ID = "m1:t1";
const PROJECT_ID = "repo:1111111111111111";

const jsonRes = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

function makeWorkingBoardSnapshot(): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: "2026-12-10T10:10:00.000Z", reason: "initial",
    projects: [{
      kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "orca-board", terminals: [],
      agents: [{
        id: AGENT_ID, terminalId: AGENT_ID, machineCode: "m1", machineLabel: null, projectId: PROJECT_ID,
        name: "claude-coder", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
        status: "working", waitingKind: null, statusSince: "2026-12-10T10:05:00.000Z", activity: "Running task", turnSeq: 2,
      }],
    }],
  });
}

function makeAssistant(id: string, text: string, ts = "2026-12-10T10:00:00.000Z"): ConversationBlock {
  return { id, sessionId: SESSION_ID, timestamp: ts, kind: "assistant_reply", text, isError: false, truncated: false, outputId: null };
}

function makeOwner(id: string, text: string, ts: string, outboundMessageId?: string): ConversationBlock {
  return {
    id, sessionId: SESSION_ID, timestamp: ts, kind: "owner_message", text, imageCount: 0, truncated: false, outputId: null,
    ...(outboundMessageId !== undefined ? { outboundMessageId: OutboundMessageIdSchema.parse(outboundMessageId) } : {}),
  };
}

interface SetupOptions {
  readonly locale?: Locale;
  readonly initialBlocks: readonly ConversationBlock[];
  readonly initialQueuedMessages?: readonly QueuedConversationMessage[];
}

function createQueuedFetch(options: SetupOptions): typeof globalThis.fetch {
  let sendSeq = 0;
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "POST" && path === `/api/agents/${AGENT_ID}/messages`) {
      sendSeq += 1;
      return jsonRes({
        messageId: `msg:6100000000${String(sendSeq).padStart(2, "0")}`,
        agentId: AGENT_ID, deliveryState: "queued",
        sentAt: `2026-12-10T10:11:0${String(sendSeq)}.000Z`, imageCount: 0,
      });
    }
    if (path === `/api/agents/${AGENT_ID}/conversation`) {
      return jsonRes({
        agentId: AGENT_ID, serverTime: "2026-12-10T10:10:00.000Z", conversationSeq: 1,
        hasPreviousSessions: false, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true,
        blocks: options.initialBlocks, olderCursor: null, hasMoreOlder: false,
        ...(options.initialQueuedMessages !== undefined ? { queuedMessages: options.initialQueuedMessages } : {}),
      });
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

async function openWorkingConversation(options: SetupOptions) {
  const user = userEvent.setup();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const fakeFetch = createQueuedFetch(options);
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: fakeFetch });
  const ownerSendClient = createOwnerSendClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: fakeFetch });
  const eventAdapter: EventStreamAdapter = { subscribeEvents: (...a) => Promise.resolve(boardStream.toIterable(a[1].signal)) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...a) => Promise.resolve(convStream.toIterable(a[1].signal)) };
  const screenAdapter: TerminalScreenStreamAdapter = { watchScreen: (...a) => Promise.resolve(screenStream.toIterable(a[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} ownerSendClient={ownerSendClient}
      eventStreamAdapter={eventAdapter} conversationStreamAdapter={convAdapter} terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore} initialLocale={options.locale ?? "zh-CN"}
      now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeWorkingBoardSnapshot());
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId(`project-row-${PROJECT_ID}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await waitFor(() => { expect(within(sidebar).getByTestId(`agent-open-${AGENT_ID}`)).toBeTruthy(); });
  await user.click(within(sidebar).getByTestId(`agent-open-${AGENT_ID}`));
  await waitFor(() => {
    expect(screen.getByTestId("conversation-blocks")).toBeTruthy();
    expect(screen.getByTestId("composer-textarea")).toBeTruthy();
  });
  let seq = 1;
  const pushQueue = (queuedMessages: readonly QueuedConversationMessage[]): void => {
    seq += 1;
    convStream.push(ConversationEventSchema.parse({ kind: "conversation_queue_updated", seq, serverTime: "2026-12-10T10:11:02.000Z", agentId: AGENT_ID, sessionId: SESSION_ID, queuedMessages }));
  };
  const pushBlocks = (blocks: readonly ConversationBlock[]): void => {
    seq += 1;
    convStream.push(ConversationEventSchema.parse({ kind: "conversation_blocks_appended", seq, serverTime: "2026-12-10T10:11:05.000Z", agentId: AGENT_ID, sessionId: SESSION_ID, blocks }));
  };
  const pushRead = (messageId: string, matchedBlockId: string): void => {
    seq += 1;
    convStream.push(ConversationEventSchema.parse({
      kind: "conversation_delivery_updated", seq, serverTime: "2026-12-10T10:11:08.000Z", agentId: AGENT_ID,
      messageId: OutboundMessageIdSchema.parse(messageId), deliveryState: "read", matchedBlockId,
    }));
  };
  return { user, pushQueue, pushBlocks, pushRead };
}

const normalizeText = (raw: string | null): string => (raw ?? "").replace(/\r\n/gu, "\n").trim();
const isBeforeInDom = (a: Element, b: Element): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function isIgnoredNode(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === "textarea" || tag === "script" || tag === "style" || el.getAttribute("aria-hidden") === "true" || el.classList.contains("sr-only");
}

function findLeafMatches(root: Element, needle: string): HTMLElement[] {
  const target = normalizeText(needle);
  const all = Array.from(root.querySelectorAll("*")).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && !isIgnoredNode(el) && normalizeText(el.textContent).includes(target),
  );
  return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
}

function findQueuedBubbleMatches(needle: string): HTMLElement[] {
  expect(screen.queryByTestId("composer-queued-tray")).toBeNull();
  expect(findLeafMatches(screen.getByTestId("message-composer"), needle)).toHaveLength(0);
  const blocks = screen.getByTestId("conversation-blocks");
  return findLeafMatches(blocks, needle).filter((el) => {
    const tid = el.closest("article")?.getAttribute("data-testid") ?? "";
    return tid.startsWith("outbound-msg-") || tid.startsWith("queued-msg-");
  });
}

function findSettledBlockMatches(needle: string): HTMLElement[] {
  const blocks = screen.getByTestId("conversation-blocks");
  return findLeafMatches(blocks, needle).filter((el) => el.closest("[data-block-id]") !== null);
}

async function sendText(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  fireEvent.change(screen.getByTestId("composer-textarea"), { target: { value: text } });
  await user.click(screen.getByTestId("composer-send-button"));
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("[AC-1] places queued messages as trailing bubbles in send order at the end of conversation-blocks while AI replies append before them", async () => {
  const { user, pushBlocks } = await openWorkingConversation({ locale: "zh-CN", initialBlocks: [makeAssistant("b-a1", "AI step 1")] });
  await sendText(user, "First queued task");
  await sendText(user, "Second queued task");

  await waitFor(() => {
    expect(findQueuedBubbleMatches("First queued task")).toHaveLength(1);
    expect(findQueuedBubbleMatches("Second queued task")).toHaveLength(1);
  });
  expect(findQueuedBubbleMatches("排队中")).toHaveLength(2);
  expect(findSettledBlockMatches("First queued task")).toHaveLength(0);
  expect(findSettledBlockMatches("Second queued task")).toHaveLength(0);
  const [firstEl, secondEl] = [findQueuedBubbleMatches("First queued task")[0], findQueuedBubbleMatches("Second queued task")[0]];
  expect(firstEl !== undefined && secondEl !== undefined && isBeforeInDom(firstEl, secondEl)).toBe(true);
  expect(firstEl !== undefined && isBeforeInDom(screen.getByTestId("block-assistant-b-a1"), firstEl)).toBe(true);

  pushBlocks([makeAssistant("b-a2", "AI step 2 mid-turn", "2026-12-10T10:11:10.000Z")]);
  await waitFor(() => { expect(findSettledBlockMatches("AI step 2 mid-turn")).toHaveLength(1); });
  const a2 = screen.getByTestId("block-assistant-b-a2");
  expect(isBeforeInDom(screen.getByTestId("block-assistant-b-a1"), a2)).toBe(true);
  const [firstAfter, secondAfter] = [findQueuedBubbleMatches("First queued task")[0], findQueuedBubbleMatches("Second queued task")[0]];
  expect(firstAfter !== undefined && isBeforeInDom(a2, firstAfter)).toBe(true);
  expect(firstAfter !== undefined && secondAfter !== undefined && isBeforeInDom(firstAfter, secondAfter)).toBe(true);
  expect(findSettledBlockMatches("First queued task")).toHaveLength(0);
  expect(findSettledBlockMatches("Second queued task")).toHaveLength(0);
});

it("[AC-1] displays English Queued indicator below trailing queued bubble in en locale", async () => {
  const { user } = await openWorkingConversation({ locale: "en", initialBlocks: [makeAssistant("b-en-1", "Working on build")] });
  await sendText(user, "English queued prompt");
  await waitFor(() => { expect(findQueuedBubbleMatches("English queued prompt")).toHaveLength(1); });
  expect(findQueuedBubbleMatches("Queued")).toHaveLength(1);
  expect(findSettledBlockMatches("English queued prompt")).toHaveLength(0);
  const promptEl = findQueuedBubbleMatches("English queued prompt")[0];
  expect(promptEl !== undefined && isBeforeInDom(screen.getByTestId("block-assistant-b-en-1"), promptEl)).toBe(true);
});

it("[AC-2] moves queued bubble from end of conversation-blocks to its true conversation position with 已读 once read without duplicates", async () => {
  const { user, pushQueue, pushBlocks, pushRead } = await openWorkingConversation({ locale: "zh-CN", initialBlocks: [makeAssistant("b-a1", "Working on step 1")] });
  await sendText(user, "Check edge case B");
  await waitFor(() => { expect(findQueuedBubbleMatches("Check edge case B")).toHaveLength(1); });

  pushQueue([{ id: "q-ac2", text: "Check edge case B", timestamp: "2026-12-10T10:11:01.000Z", outboundMessageId: OutboundMessageIdSchema.parse("msg:610000000001") }]);
  pushBlocks([makeAssistant("b-a2", "Finished step 1", "2026-12-10T10:11:05.000Z")]);
  await waitFor(() => { expect(findSettledBlockMatches("Finished step 1")).toHaveLength(1); });
  const pendingEl = findQueuedBubbleMatches("Check edge case B")[0];
  expect(pendingEl !== undefined && isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), pendingEl)).toBe(true);
  expect(findSettledBlockMatches("Check edge case B")).toHaveLength(0);

  pushQueue([]);
  pushBlocks([makeOwner("b-u1", "Check edge case B", "2026-12-10T10:11:09.000Z", "msg:610000000001"), makeAssistant("b-a3", "Checked edge case B", "2026-12-10T10:11:10.000Z")]);
  pushRead("msg:610000000001", "b-u1");

  await waitFor(() => {
    expect(screen.getByTestId("block-owner-b-u1")).toBeTruthy();
    expect(findQueuedBubbleMatches("Check edge case B")).toHaveLength(0);
  });
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "排队中")).toHaveLength(0);
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "Check edge case B")).toHaveLength(1);
  expect(isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), screen.getByTestId("block-owner-b-u1"))).toBe(true);
  expect(isBeforeInDom(screen.getByTestId("block-owner-b-u1"), screen.getByTestId("block-assistant-b-a3"))).toBe(true);
  expect(screen.getByTestId("delivery-badge-b-u1").textContent).toBe("已读");
});

it("[AC-3] shows initial queuedMessages from conversations.get on a fresh browser as trailing bubbles and settles them in order", async () => {
  const { pushQueue, pushBlocks } = await openWorkingConversation({
    locale: "zh-CN", initialBlocks: [makeAssistant("b-a1", "Existing work")],
    initialQueuedMessages: [
      { id: "q-r1", text: "Remote queued first", timestamp: "2026-12-10T10:05:00.000Z" },
      { id: "q-r2", text: "Remote queued second", timestamp: "2026-12-10T10:06:00.000Z" },
    ],
  });
  await waitFor(() => {
    expect(findQueuedBubbleMatches("Remote queued first")).toHaveLength(1);
    expect(findQueuedBubbleMatches("Remote queued second")).toHaveLength(1);
  });
  expect(findQueuedBubbleMatches("排队中")).toHaveLength(2);
  expect(findSettledBlockMatches("Remote queued first")).toHaveLength(0);

  pushQueue([{ id: "q-r2", text: "Remote queued second", timestamp: "2026-12-10T10:06:00.000Z" }]);
  pushBlocks([makeOwner("b-u1", "Remote queued first", "2026-12-10T10:11:02.000Z"), makeAssistant("b-a2", "Replied to first", "2026-12-10T10:11:03.000Z")]);
  await waitFor(() => {
    expect(findQueuedBubbleMatches("Remote queued first")).toHaveLength(0);
    expect(findSettledBlockMatches("Remote queued first")).toHaveLength(1);
  });
  const secondStillQueued = findQueuedBubbleMatches("Remote queued second")[0];
  expect(secondStillQueued !== undefined && isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), secondStillQueued)).toBe(true);

  pushQueue([]);
  pushBlocks([makeOwner("b-u2", "Remote queued second", "2026-12-10T10:11:05.000Z")]);
  await waitFor(() => {
    expect(findQueuedBubbleMatches("Remote queued second")).toHaveLength(0);
    expect(findSettledBlockMatches("Remote queued second")).toHaveLength(1);
  });
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "排队中")).toHaveLength(0);
  expect(isBeforeInDom(screen.getByTestId("block-owner-b-u1"), screen.getByTestId("block-assistant-b-a2"))).toBe(true);
  expect(isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), screen.getByTestId("block-owner-b-u2"))).toBe(true);
});

it("[AC-3] reflects live SSE conversation_queue_updated on a fresh browser as trailing bubble and clears after consumption", async () => {
  const { pushQueue, pushBlocks } = await openWorkingConversation({ locale: "zh-CN", initialBlocks: [makeAssistant("b-a1", "Initial reply")], initialQueuedMessages: [] });
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "排队中")).toHaveLength(0);

  pushQueue([{ id: "q-sse-1", text: "Phone queued live", timestamp: "2026-12-10T10:11:01.000Z" }]);
  await waitFor(() => { expect(findQueuedBubbleMatches("Phone queued live")).toHaveLength(1); });
  expect(findQueuedBubbleMatches("排队中")).toHaveLength(1);
  expect(findSettledBlockMatches("Phone queued live")).toHaveLength(0);

  pushQueue([]);
  pushBlocks([makeOwner("b-u-live", "Phone queued live", "2026-12-10T10:11:03.000Z")]);
  await waitFor(() => {
    expect(findQueuedBubbleMatches("Phone queued live")).toHaveLength(0);
    expect(findSettledBlockMatches("Phone queued live")).toHaveLength(1);
  });
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "排队中")).toHaveLength(0);
  expect(isBeforeInDom(screen.getByTestId("block-assistant-b-a1"), screen.getByTestId("block-owner-b-u-live"))).toBe(true);
});

it("[AC-4] deduplicates multi-line message across queue update and unwrapped owner_message without pasted_content tags", async () => {
  const multiLine = "Plan summary:\nLine 1 keep <title>ok</title>\nLine 2 verify queue\nLine 3 done";
  const { user, pushQueue, pushBlocks, pushRead } = await openWorkingConversation({ locale: "zh-CN", initialBlocks: [makeAssistant("b-a1", "Step 1")] });
  await sendText(user, multiLine);
  await waitFor(() => { expect(findQueuedBubbleMatches("Plan summary:")).toHaveLength(1); });

  pushQueue([{ id: "q-ml-1", text: multiLine, timestamp: "2026-12-10T10:11:01.000Z" }]);
  pushBlocks([makeAssistant("b-a2", "Mid-turn work", "2026-12-10T10:11:04.000Z")]);
  await waitFor(() => { expect(findSettledBlockMatches("Mid-turn work")).toHaveLength(1); });
  const queuedEl = findQueuedBubbleMatches("Plan summary:")[0];
  expect(queuedEl !== undefined && isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), queuedEl)).toBe(true);
  expect(findSettledBlockMatches("Plan summary:")).toHaveLength(0);

  pushQueue([]);
  pushBlocks([makeOwner("b-u-ml", multiLine, "2026-12-10T10:11:07.000Z", "msg:610000000001"), makeAssistant("b-a3", "Acked multi-line", "2026-12-10T10:11:08.000Z")]);
  pushRead("msg:610000000001", "b-u-ml");

  await waitFor(() => {
    expect(screen.getByTestId("block-owner-b-u-ml")).toBeTruthy();
    expect(findQueuedBubbleMatches("Plan summary:")).toHaveLength(0);
  });
  const ownerEl = screen.getByTestId("block-owner-b-u-ml");
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "排队中")).toHaveLength(0);
  expect(findLeafMatches(screen.getByTestId("conversation-view"), "Plan summary:")).toHaveLength(1);
  expect(ownerEl.textContent).toContain("Line 1 keep <title>ok</title>");
  expect(ownerEl.textContent).not.toContain("<pasted_content");
  expect(isBeforeInDom(screen.getByTestId("block-assistant-b-a2"), ownerEl)).toBe(true);
  expect(isBeforeInDom(ownerEl, screen.getByTestId("block-assistant-b-a3"))).toBe(true);
  expect(screen.getByTestId("delivery-badge-b-u-ml").textContent).toBe("已读");
});
