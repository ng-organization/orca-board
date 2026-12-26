// @vitest-environment happy-dom
import {
  Segment3BoardEventSchema, parseJson,
  type ConversationEvent, type Segment3BoardEvent, type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore, type LocationHistoryLike } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { IDS, PROJECT_A, spec, waitForSidebar, type TermSpec } from "../../testing/agents-tree/team-tree-test-fixture.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage } from "../../testing/conversation/board-conversation-test-fixture.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";

const SERVER_TIME = "2026-12-10T10:10:00.000Z";
const RELOGIN_CODE = "relogin_code_0123456789";
const RELOGIN_TOKEN = "tok_owner_relogin_0123456789abcdef";
const PinBodySchema = z.object({ pinned: z.boolean() });

type PinResponder = (req: { readonly terminalId: string; readonly pinned: boolean }) => Promise<Response>;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  globalThis.sessionStorage.clear();
});

function createFakeLocation(): { readonly target: LocationHistoryLike; readonly triggerCode: (code: string) => void } {
  const locationState = { pathname: "/", search: "", hash: "" };
  const listenersByType = new Map<"hashchange", Set<() => void>>([["hashchange", new Set()]]);
  const target: LocationHistoryLike = {
    location: locationState,
    history: { replaceState: () => { locationState.hash = ""; } },
    addEventListener: (type, listener) => { listenersByType.get(type)?.add(listener); },
    removeEventListener: (type, listener) => { listenersByType.get(type)?.delete(listener); },
  };
  return {
    target,
    triggerCode: (code: string): void => {
      locationState.hash = `#code=${code}`;
      for (const listener of listenersByType.get("hashchange") ?? []) listener();
    },
  };
}

function makeSnapshot(specs: readonly TermSpec[]): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot", reason: "initial", seq: 1, serverTime: SERVER_TIME,
    projects: [{
      kind: "local", id: PROJECT_A, machineCode: "m1", name: "alpha-team",
      agents: specs.filter((s) => s.ai).map((s) => ({
        id: s.id, terminalId: s.id, machineCode: "m1", machineLabel: null, projectId: PROJECT_A,
        name: s.name, provider: "claude_code", status: s.status ?? "idle",
        waitingKind: s.status === "waiting" ? "answer" : null,
        statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
      terminals: specs.filter((s) => !s.ai).map((s) => ({
        id: s.id, machineCode: "m1", machineLabel: null, projectId: PROJECT_A,
        name: s.name, command: "bash", title: null, startedAt: "2026-12-10T09:50:00.000Z",
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
    }],
  });
}

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

function defaultPinResponse(req: { readonly terminalId: string; readonly pinned: boolean }): Promise<Response> {
  return jsonResponse({ terminalId: req.terminalId, pinnedAt: req.pinned ? SERVER_TIME : null });
}

function createPinBoardFetch(
  pinRequests: { readonly terminalId: string; readonly pinned: boolean }[],
  convStream: QueueStream<ConversationEvent>,
  onPin: PinResponder,
): typeof globalThis.fetch {
  const baseFetch = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, convStream);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const pathname = new URL(req.url).pathname;
    if (pathname === "/api/pairing/exchange" && req.method.toUpperCase() === "POST") {
      return jsonResponse({
        token: RELOGIN_TOKEN, tokenType: "Bearer", identity: { kind: "owner" },
        device: { id: "dev:0194b8c2a1f04e7b", name: "Board", pairedAt: SERVER_TIME, lastUsedAt: SERVER_TIME },
        expiresAt: null,
      });
    }
    const match = /\/api\/terminals\/([^/?]+)\/pin$/u.exec(pathname);
    if (match?.[1] !== undefined && req.method.toUpperCase() === "POST") {
      const entry = { terminalId: decodeURIComponent(match[1]), pinned: parseJson(await req.text(), PinBodySchema).pinned };
      pinRequests.push(entry);
      return onPin(entry);
    }
    return baseFetch(req);
  };
}

function setupBoard(
  initialSpecs: readonly TermSpec[],
  options: { readonly locale?: "zh-CN" | "en"; readonly onPin?: PinResponder } = {},
) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStreams: QueueStream<Segment3BoardEvent>[] = [];
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const pinRequests: { readonly terminalId: string; readonly pinned: boolean }[] = [];
  const fakeLocation = createFakeLocation();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(),
    fetch: createPinBoardFetch(pinRequests, convStream, options.onPin ?? defaultPinResponse),
  });
  const eventStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      const stream = new QueueStream<Segment3BoardEvent>();
      boardStreams.push(stream);
      return Promise.resolve(stream.toIterable(args[1].signal));
    },
  };
  const conversationStreamAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const terminalScreenStreamAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventStreamAdapter}
      conversationStreamAdapter={conversationStreamAdapter} terminalScreenStreamAdapter={terminalScreenStreamAdapter}
      credentialStore={credentialStore} initialLocale={options.locale ?? "zh-CN"}
      pairingSuccessDelayMs={0}
      now={() => Date.parse(SERVER_TIME)} locationHistory={fakeLocation.target}
    />,
  );
  const boardStream = boardStreams[0];
  if (boardStream === undefined) throw new Error("initial board event stream was not subscribed");
  boardStream.push(makeSnapshot(initialSpecs));
  return { boardStream, boardStreams, pinRequests, credentialStore, fakeLocation };
}

it("sends POST /api/terminals/{terminalId}/pin for AI and plain terminals inside project card without pinned-section", async () => {
  const plainSpec = spec("T", "m1:t30", { ai: false, name: "build-shell" });
  const aiSpec = spec("S", IDS.S, { name: "lead-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const { pinRequests } = setupBoard([aiSpec, plainSpec], { locale: "en" });
  const sidebar = await screen.findByTestId("sidebar-project-list");
  expect(within(sidebar).queryByTestId("pinned-section")).toBeNull();
  const user = userEvent.setup();

  const aiRow = await within(sidebar).findByTestId(`agent-row-${IDS.S}`);
  expect(aiRow.querySelector("[data-pin-icon]")).not.toBeNull();
  expect(within(sidebar).getByTestId(`project-row-${PROJECT_A}`).querySelector("[data-pin-icon]")).not.toBeNull();
  const unpinBtn = within(aiRow).getByRole("button", { name: /unpin lead-ai/iu });
  expect(unpinBtn.getAttribute("aria-pressed")).toBe("true");
  await user.click(unpinBtn);

  await user.click(within(sidebar).getByTestId(`plain-terminals-toggle-${PROJECT_A}`));
  const pinPlainBtn = within(within(sidebar).getByTestId("plain-terminal-row-m1:t30")).getByRole("button", { name: /\bpin build-shell/iu });
  expect(pinPlainBtn.getAttribute("aria-pressed")).toBe("false");
  await user.click(pinPlainBtn);

  await waitFor(() => {
    expect(pinRequests).toEqual([{ terminalId: IDS.S, pinned: false }, { terminalId: "m1:t30", pinned: true }]);
  });
});

it("removes pinned AI and plain terminal rows immediately on agent_removed and terminal_removed and clears project pin icon", async () => {
  const aiSpec = spec("S", IDS.S, { name: "pinned-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "pinned-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const { boardStream } = setupBoard([aiSpec, plainSpec, spec("Q", IDS.Q, { name: "stay-alive-ai" })]);
  const sidebar = await screen.findByTestId("sidebar-project-list");
  expect(within(sidebar).getByTestId(`project-row-${PROJECT_A}`).querySelector("[data-pin-icon]")).not.toBeNull();
  expect(within(sidebar).getByTestId("plain-terminal-row-m1:t30")).toBeTruthy();

  boardStream.push(Segment3BoardEventSchema.parse({ kind: "agent_removed", seq: 2, serverTime: "2026-12-10T10:11:00.000Z", projectId: PROJECT_A, agentId: IDS.S }));
  await waitFor(() => {
    expect(within(sidebar).queryByTestId(`agent-row-${IDS.S}`)).toBeNull();
    expect(within(sidebar).getByTestId("plain-terminal-row-m1:t30")).toBeTruthy();
    expect(within(sidebar).getByTestId(`project-row-${PROJECT_A}`).querySelector("[data-pin-icon]")).not.toBeNull();
  });

  boardStream.push(Segment3BoardEventSchema.parse({ kind: "terminal_removed", seq: 3, serverTime: "2026-12-10T10:12:00.000Z", projectId: PROJECT_A, terminalId: "m1:t30" }));
  await waitFor(() => {
    expect(within(sidebar).queryByTestId("plain-terminal-row-m1:t30")).toBeNull();
    expect(within(sidebar).getByTestId(`project-row-${PROJECT_A}`).querySelector("[data-pin-icon]")).toBeNull();
  });
});

it("auto-opens first pinned plain terminal when its pinnedAt is earliest", async () => {
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "first-shell", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const aiSpec = spec("S", IDS.S, { name: "second-ai", pinnedAt: "2026-12-10T10:02:00.000Z" });
  setupBoard([aiSpec, plainSpec]);
  expect((await screen.findByTestId("terminal-screen-view")).textContent).toContain("first-shell");
});

it("deduplicates in-flight pin clicks per terminalId and allows retrying after settlement", async () => {
  const pendingFirstPin: { resolve: ((res: Response) => void) | null } = { resolve: null };
  const { pinRequests } = setupBoard([spec("S", IDS.S, { name: "lead-ai" }), spec("Q", IDS.Q, { name: "peer-ai" })], {
    locale: "en",
    onPin: (req) => req.terminalId === IDS.S && pendingFirstPin.resolve === null
      ? new Promise<Response>((resolve) => { pendingFirstPin.resolve = resolve; })
      : defaultPinResponse(req),
  });
  await waitForSidebar([PROJECT_A]);
  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");
  const leadPinBtn = within(within(sidebar).getByTestId(`agent-row-${IDS.S}`)).getByRole("button", { name: /\bpin lead-ai/iu });
  const peerPinBtn = within(within(sidebar).getByTestId(`agent-row-${IDS.Q}`)).getByRole("button", { name: /\bpin peer-ai/iu });

  await user.click(leadPinBtn);
  await user.click(leadPinBtn);
  await user.click(peerPinBtn);
  await waitFor(() => { expect(pinRequests).toEqual([{ terminalId: IDS.S, pinned: true }, { terminalId: IDS.Q, pinned: true }]); });

  const settle = pendingFirstPin.resolve;
  if (settle === null) throw new Error("expected first pin request to be pending");
  await act(async () => { settle(await defaultPinResponse({ terminalId: IDS.S, pinned: true })); });
  await user.click(leadPinBtn);
  await waitFor(() => { expect(pinRequests).toHaveLength(3); expect(pinRequests[2]).toEqual({ terminalId: IDS.S, pinned: true }); });
});

it("displays error banner when pin request fails with BACKEND_UNAVAILABLE", async () => {
  setupBoard([spec("S", IDS.S, { name: "lead-ai" })], {
    locale: "en",
    onPin: () => jsonResponse({ defined: true, status: 503, code: "BACKEND_UNAVAILABLE", message: "BACKEND_UNAVAILABLE" }, 503),
  });
  await waitForSidebar([PROJECT_A]);
  const user = userEvent.setup();
  await user.click(within(within(screen.getByTestId("sidebar-project-list")).getByTestId(`agent-row-${IDS.S}`)).getByRole("button", { name: /\bpin lead-ai/iu }));
  expect((await screen.findByTestId("error-banner")).getAttribute("role")).toBe("alert");
});

it("logs out on UNAUTHORIZED pin failure and auto-opens first pinned item again after re-login", async () => {
  const initialPinned = spec("S", IDS.S, { name: "first-login-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const reloginPinned = spec("Q", IDS.Q, { name: "second-login-ai", pinnedAt: "2026-12-10T10:03:00.000Z" });
  const { boardStreams, credentialStore, fakeLocation } = setupBoard([initialPinned], {
    locale: "en",
    onPin: () => jsonResponse({ defined: true, status: 401, code: "UNAUTHORIZED", message: "UNAUTHORIZED" }, 401),
  });
  expect((await screen.findByTestId("conversation-view")).textContent).toContain("first-login-ai");
  const user = userEvent.setup();
  await user.click(within(within(screen.getByTestId("sidebar-project-list")).getByTestId(`agent-row-${IDS.S}`)).getByRole("button", { name: /unpin first-login-ai/iu }));

  await screen.findByTestId("auth-required");
  expect(credentialStore.read()).toBeNull();
  expect(screen.getByTestId("error-banner")).toBeTruthy();

  act(() => { fakeLocation.triggerCode(RELOGIN_CODE); });
  await waitFor(() => { expect(credentialStore.read()).toBe(RELOGIN_TOKEN); expect(boardStreams).toHaveLength(2); });
  boardStreams[1]?.push(makeSnapshot([reloginPinned]));
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent).toContain("second-login-ai"); });
});
