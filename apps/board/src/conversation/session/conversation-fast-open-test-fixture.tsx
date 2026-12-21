// #1049 acceptance harness: real BoardApp + fake API fetch + fake live conversation adapter.
// Every first-screen GET and every live subscription can be held open per agent and released later,
// so tests can order "first screen" vs "live connection" freely without touching private modules.
import {
  ConversationEventSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
  type SubscribeConversationInput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { ORPCError } from "@orpc/client";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore, type CredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../../testing/conversation/board-conversation-test-fixture.ts";
import type { ConversationStreamAdapter } from "./conversation-stream.ts";

const TS = "2026-12-20T09:00:00.000Z";
const PROJECT_ID = "repo:1049104910491049";
const SESSION_ID = "sess-fast-open";

export interface FastOpenAgent {
  readonly id: string;
  readonly name: string;
}

type RawBlock = Readonly<Record<string, unknown>>;

export function replyBlock(id: string, text: string): RawBlock {
  return { id, sessionId: SESSION_ID, timestamp: TS, kind: "assistant_reply", text, isError: false, truncated: false, outputId: null };
}

export function ownerBlock(id: string, text: string): RawBlock {
  return { id, sessionId: SESSION_ID, timestamp: TS, kind: "owner_message", text, imageCount: 0, truncated: false, outputId: null };
}

export function makePage(agentId: string, seq: number, blocks: readonly RawBlock[]): unknown {
  return {
    agentId, serverTime: TS, conversationSeq: seq, hasPreviousSessions: false, mode: "conversation",
    sessionId: SESSION_ID, isCurrentSession: true, olderCursor: null, hasMoreOlder: false, blocks,
  };
}

export function appendEvent(agentId: string, seq: number, block: RawBlock): ConversationEvent {
  return ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: TS, agentId, sessionId: SESSION_ID, blocks: [block],
  });
}

export function updateEvent(agentId: string, seq: number, block: RawBlock): ConversationEvent {
  return ConversationEventSchema.parse({
    kind: "conversation_block_updated", seq, serverTime: TS, agentId, sessionId: SESSION_ID, block,
  });
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

interface HeldCall {
  readonly agentId: string;
  readonly signal: AbortSignal;
  readonly open: () => void;
}

function settleHeld(held: HeldCall[], agentId: string): HeldCall[] {
  const rest: HeldCall[] = [];
  for (const call of held) {
    if (call.agentId !== agentId) rest.push(call);
    else if (!call.signal.aborted) call.open();
  }
  return rest;
}

function waitUntilReleased<T>(signal: AbortSignal, register: (open: (value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    signal.addEventListener("abort", () => { reject(abortError()); }, { once: true });
    register(resolve);
  });
}

interface FirstScreenCall {
  readonly agentId: string;
  readonly search: URLSearchParams;
  readonly signal: AbortSignal;
}

/** Fake `GET /api/agents/:id/conversation`: answers with the agent's current page unless that agent is held. */
class FakeConversationServer {
  readonly getCalls: FirstScreenCall[] = [];
  private readonly pages = new Map<string, unknown>();
  private readonly holding = new Set<string>();
  private held: HeldCall[] = [];

  setPage(agentId: string, page: unknown): void { this.pages.set(agentId, page); }

  hold(agentId: string): void { this.holding.add(agentId); }

  release(agentId: string, page: unknown): void {
    this.pages.set(agentId, page);
    this.holding.delete(agentId);
    this.held = settleHeld(this.held, agentId);
  }

  /** Every first-screen GET of the current conversation (no sessionId, no beforeCursor), aborted or not. */
  firstScreenCalls(agentId: string): readonly FirstScreenCall[] {
    return this.getCalls.filter((c) => c.agentId === agentId && !c.search.has("sessionId") && !c.search.has("beforeCursor"));
  }

  /** First-screen GETs that are still wanted (not aborted by the board). */
  liveFirstScreenCalls(agentId: string): readonly FirstScreenCall[] {
    return this.firstScreenCalls(agentId).filter((c) => !c.signal.aborted);
  }

  handle(agentId: string, url: URL, signal: AbortSignal): Promise<Response> {
    this.getCalls.push({ agentId, search: url.searchParams, signal });
    if (!this.holding.has(agentId)) return Promise.resolve(this.answer(agentId));
    return waitUntilReleased<Response>(signal, (resolve) => {
      this.held.push({ agentId, signal, open: () => { resolve(this.answer(agentId)); } });
    });
  }

  private answer(agentId: string): Response {
    const page = this.pages.get(agentId);
    return page === undefined ? jsonRes({ message: "no page" }, 404) : jsonRes(page);
  }
}

interface LiveSubscribeCall {
  readonly agentId: string;
  readonly input: SubscribeConversationInput;
  readonly signal: AbortSignal;
}

/** Fake live conversation connection: resolves at once unless the agent is held; `push` feeds the newest stream. */
class FakeConversationStreams implements ConversationStreamAdapter {
  readonly calls: LiveSubscribeCall[] = [];
  private readonly holding = new Set<string>();
  private held: HeldCall[] = [];
  private readonly streams = new Map<string, QueueStream<ConversationEvent>>();
  private readonly deliveredCount = new Map<string, number>();

  hold(agentId: string): void { this.holding.add(agentId); }

  /** How many live events the board has already read off this agent's connections. */
  delivered(agentId: string): number { return this.deliveredCount.get(agentId) ?? 0; }

  release(agentId: string): void {
    this.holding.delete(agentId);
    this.held = settleHeld(this.held, agentId);
  }

  push(agentId: string, event: ConversationEvent): void { this.streams.get(agentId)?.push(event); }

  liveCalls(agentId: string): readonly LiveSubscribeCall[] {
    return this.calls.filter((c) => c.agentId === agentId && !c.signal.aborted);
  }

  subscribeConversation(
    input: SubscribeConversationInput,
    options: { readonly signal: AbortSignal; readonly lastEventId?: string },
  ): Promise<AsyncIterable<ConversationEvent>> {
    const agentId: string = input.agentId;
    this.calls.push({ agentId, input, signal: options.signal });
    const connect = (): AsyncIterable<ConversationEvent> => {
      const queue = new QueueStream<ConversationEvent>();
      this.streams.set(agentId, queue);
      return this.countDeliveries(agentId, queue.toIterable(options.signal));
    };
    if (!this.holding.has(agentId)) return Promise.resolve(connect());
    return waitUntilReleased<AsyncIterable<ConversationEvent>>(options.signal, (resolve) => {
      this.held.push({ agentId, signal: options.signal, open: () => { resolve(connect()); } });
    });
  }

  private countDeliveries(agentId: string, source: AsyncIterable<ConversationEvent>): AsyncIterable<ConversationEvent> {
    return {
      [Symbol.asyncIterator]: () => {
        const inner = source[Symbol.asyncIterator]();
        return {
          next: async (): Promise<IteratorResult<ConversationEvent>> => {
            const res = await inner.next();
            if (res.done !== true) this.deliveredCount.set(agentId, this.delivered(agentId) + 1);
            return res;
          },
        };
      },
    };
  }
}

function makeBoardSnapshot(agents: readonly FastOpenAgent[]): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: TS, reason: "initial",
    projects: [{
      kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "fast-open-repo",
      agents: agents.map((a) => ({
        id: a.id, terminalId: a.id, machineCode: "m1", machineLabel: null, projectId: PROJECT_ID, name: a.name,
        parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
        waitingKind: null, statusSince: TS, activity: null, turnSeq: 1,
      })),
    }],
  });
}

/** Board-wide event feed: every (re)subscribe gets the snapshot; `rejectWithUnauthorized` fails the active one with 401. */
class FakeBoardFeed implements EventStreamAdapter {
  private failActive: (() => void) | null = null;
  private readonly snapshot: Segment5BoardEvent;

  constructor(snapshot: Segment5BoardEvent) { this.snapshot = snapshot; }

  rejectWithUnauthorized(): void { this.failActive?.(); }

  subscribeEvents(...args: Parameters<EventStreamAdapter["subscribeEvents"]>): ReturnType<EventStreamAdapter["subscribeEvents"]> {
    const queue = new QueueStream<Segment5BoardEvent>();
    queue.push(this.snapshot);
    const inner = queue.toIterable(args[1].signal)[Symbol.asyncIterator]();
    const failure = Promise.withResolvers<IteratorResult<Segment5BoardEvent>>();
    this.failActive = () => { failure.reject(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" })); };
    return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.race([inner.next(), failure.promise]) }) });
  }
}

function createHashTarget() {
  const listeners = new Set<() => void>();
  const location = { pathname: "/", search: "", hash: "" };
  return {
    target: {
      location,
      history: { replaceState: (): void => { location.hash = ""; } },
      addEventListener: (type: string, fn: () => void): void => { if (type === "hashchange") listeners.add(fn); },
      removeEventListener: (type: string, fn: () => void): void => { if (type === "hashchange") listeners.delete(fn); },
    },
    pushHash: (hash: string): void => { location.hash = hash; for (const fn of listeners) fn(); },
  };
}

const PAIRED_DEVICE = { id: "dev:0194b8c2a1f04e7b", name: "Board", pairedAt: TS, lastUsedAt: TS };

function createFakeFetch(server: FakeConversationServer): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/pairing/exchange" && req.method === "POST") {
      return Promise.resolve(jsonRes({ token: "tok-after-401", tokenType: "Bearer", identity: { kind: "owner" }, device: PAIRED_DEVICE, expiresAt: null }));
    }
    if (path === "/api/questions" && req.method === "GET") {
      return Promise.resolve(jsonRes({ serverTime: TS, totalCount: 0, questions: [], groups: [] }));
    }
    const conv = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path);
    if (conv !== null && req.method === "GET") return server.handle(conv[1] ?? "", url, req.signal);
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
}

export interface FastOpenHarness {
  readonly server: FakeConversationServer;
  readonly streams: FakeConversationStreams;
  readonly credentialStore: CredentialStore;
  readonly rejectBoardWithUnauthorized: () => void;
  readonly pushHash: (hash: string) => void;
}

export function renderFastOpenBoard(agents: readonly FastOpenAgent[], locale: Locale): FastOpenHarness {
  const server = new FakeConversationServer();
  const streams = new FakeConversationStreams();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const feed = new FakeBoardFeed(makeBoardSnapshot(agents));
  const { target, pushHash } = createHashTarget();
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeFetch(server) });
  render(
    <StrictMode>
      <BoardApp
        apiBundle={apiBundle} eventStreamAdapter={feed} conversationStreamAdapter={streams}
        credentialStore={credentialStore} initialLocale={locale} pairingSuccessDelayMs={0}
        now={() => Date.parse(TS)} locationHistory={target}
      />
    </StrictMode>,
  );
  return { server, streams, credentialStore, rejectBoardWithUnauthorized: () => { feed.rejectWithUnauthorized(); }, pushHash };
}

/** Text of every rendered AI reply bubble, in on-screen order, keyed by block id. */
export function readReplyBubbles(): ReadonlyArray<readonly [string, string]> {
  return screen.queryAllByTestId(/^block-assistant-/u).map((el) => [el.getAttribute("data-testid") ?? "", el.textContent] as const);
}

/** The list that currently offers the agent rows: drawer on phones, sidebar on desktop, full list otherwise. */
export function findAgentList(): HTMLElement {
  const candidates = ["mobile-drawer-content", "sidebar-project-list", "project-list"];
  for (const id of candidates) {
    const el = screen.queryByTestId(id);
    if (el !== null) return el;
  }
  throw new Error("no agent list on screen");
}

export function findProjectToggle(list: HTMLElement): HTMLElement | null {
  const toggle = within(list).queryByTestId(`project-row-${PROJECT_ID}`)?.querySelector('[aria-expanded="false"]');
  return toggle instanceof HTMLElement ? toggle : null;
}

/**
 * Opens one throwaway conversation and tears it down, so the first real test of a file does not pay the
 * one-off cost of the first conversation render inside its own time budget. Call it from `beforeAll`.
 */
export async function warmUpConversationView(): Promise<void> {
  const agent: FastOpenAgent = { id: "m1:t99", name: "warm-up" };
  const h = renderFastOpenBoard([agent], "en");
  h.server.setPage(agent.id, makePage(agent.id, 1, [replyBlock("warm-r1", "**Warm.** up")]));
  const list = await screen.findByTestId(/^(?:sidebar-)?project-list$/u);
  const toggle = findProjectToggle(list);
  if (toggle !== null) fireEvent.click(toggle);
  fireEvent.click(await within(list).findByTestId(`agent-open-${agent.id}`));
  await screen.findByTestId("block-assistant-warm-r1");
  cleanup();
  globalThis.localStorage.clear();
}
