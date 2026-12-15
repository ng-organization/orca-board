// @vitest-environment happy-dom
import {
  Segment3BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type Segment3BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { EventStreamAdapter } from "../../agents/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/auth.ts";
import { createBoardApiClient } from "../../shared/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/terminal-screen-stream.ts";
import {
  IDS,
  PROJECT_A,
  spec,
  waitForSidebar,
  type TermSpec,
} from "../../testing/agents-tree/team-tree-test-fixture.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
} from "../../testing/conversation/board-conversation-test-fixture.ts";

const SERVER_TIME = "2026-12-10T10:10:00.000Z";
const PinBodySchema = z.object({ pinned: z.boolean() });

afterEach(() => {
  cleanup();
});

function makeSnapshot(specs: readonly TermSpec[]): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot",
    reason: "initial",
    seq: 1,
    serverTime: SERVER_TIME,
    projects: [
      {
        kind: "local",
        id: PROJECT_A,
        machineCode: "m1",
        name: "alpha-team",
        agents: specs
          .filter((s) => s.ai)
          .map((s) => ({
            id: s.id,
            terminalId: s.id,
            machineCode: "m1",
            machineLabel: null,
            projectId: PROJECT_A,
            name: s.name,
            provider: "claude_code",
            status: s.status ?? "idle",
            waitingKind: s.status === "waiting" ? "answer" : null,
            statusSince: "2026-12-10T10:00:00.000Z",
            activity: "Ready",
            turnSeq: 2,
            conversationSeq: 2,
            parentTerminalId: s.parent,
            roleLabel: s.role,
            groupLabel: s.group,
            ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
          })),
        terminals: specs
          .filter((s) => !s.ai)
          .map((s) => ({
            id: s.id,
            machineCode: "m1",
            machineLabel: null,
            projectId: PROJECT_A,
            name: s.name,
            command: "bash",
            title: null,
            startedAt: "2026-12-10T09:50:00.000Z",
            parentTerminalId: s.parent,
            roleLabel: s.role,
            groupLabel: s.group,
            ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
          })),
      },
    ],
  });
}

function setupBoard(initialSpecs: readonly TermSpec[], locale: "zh-CN" | "en" = "zh-CN") {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const pinRequests: { readonly terminalId: string; readonly pinned: boolean }[] = [];
  const baseFetch = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    convStream,
  );
  const fetchWithPin: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const match = /\/api\/terminals\/([^/?]+)\/pin$/u.exec(new URL(req.url).pathname);
    if (match?.[1] !== undefined && req.method.toUpperCase() === "POST") {
      const terminalId = decodeURIComponent(match[1]);
      const parsed = parseJson(await req.text(), PinBodySchema);
      pinRequests.push({ terminalId, pinned: parsed.pinned });
      return new Response(
        JSON.stringify({ terminalId, pinnedAt: parsed.pinned ? SERVER_TIME : null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return baseFetch(input, init);
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: fetchWithPin,
  });
  const eventStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const conversationStreamAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const terminalScreenStreamAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={eventStreamAdapter}
      conversationStreamAdapter={conversationStreamAdapter}
      terminalScreenStreamAdapter={terminalScreenStreamAdapter}
      credentialStore={credentialStore}
      initialLocale={locale}
      now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot(initialSpecs));
  return { boardStream, pinRequests };
}

it("sends POST /api/terminals/{terminalId}/pin for AI and plain terminals and unpins from pinned section in English", async () => {
  const plainSpec = spec("T", "m1:t30", { ai: false, name: "build-shell" });
  const aiSpec = spec("S", IDS.S, { name: "lead-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const { pinRequests } = setupBoard([aiSpec, plainSpec], "en");
  await waitForSidebar([PROJECT_A]);
  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");

  const pinnedSection = within(sidebar).getByTestId("pinned-section");
  expect(pinnedSection.getAttribute("aria-label")).toBe("Pinned");
  const unpinBtn = within(pinnedSection).getByRole("button", { name: /unpin lead-ai/iu });
  expect(unpinBtn.getAttribute("aria-pressed")).toBe("true");
  await user.click(unpinBtn);

  const plainToggle = within(sidebar).getByTestId(`plain-terminals-toggle-${PROJECT_A}`);
  await user.click(plainToggle);
  const plainRow = within(sidebar).getByTestId("plain-terminal-row-m1:t30");
  const pinPlainBtn = within(plainRow).getByRole("button", { name: /\bpin build-shell/iu });
  expect(pinPlainBtn.getAttribute("aria-pressed")).toBe("false");
  await user.click(pinPlainBtn);

  await waitFor(() => {
    expect(pinRequests).toEqual([
      { terminalId: IDS.S, pinned: false },
      { terminalId: "m1:t30", pinned: true },
    ]);
  });
});

it("removes pinned AI and plain terminal rows immediately on agent_removed and terminal_removed and hides empty section", async () => {
  const aiSpec = spec("S", IDS.S, { name: "pinned-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "pinned-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const extraAi = spec("Q", IDS.Q, { name: "stay-alive-ai" });
  const { boardStream } = setupBoard([aiSpec, plainSpec, extraAi]);

  const sidebar = await screen.findByTestId("sidebar-project-list");
  expect(within(sidebar).getByTestId("pinned-section")).toBeTruthy();

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "agent_removed",
      seq: 2,
      serverTime: "2026-12-10T10:11:00.000Z",
      projectId: PROJECT_A,
      agentId: IDS.S,
    }),
  );
  await waitFor(() => {
    expect(within(sidebar).queryByTestId(`pinned-agent-row-${IDS.S}`)).toBeNull();
    expect(within(sidebar).getByTestId("pinned-terminal-row-m1:t30")).toBeTruthy();
  });

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "terminal_removed",
      seq: 3,
      serverTime: "2026-12-10T10:12:00.000Z",
      projectId: PROJECT_A,
      terminalId: "m1:t30",
    }),
  );
  await waitFor(() => {
    expect(within(sidebar).queryByTestId("pinned-section")).toBeNull();
  });
});

it("auto-opens first pinned plain terminal when its pinnedAt is earliest", async () => {
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "first-shell", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const aiSpec = spec("S", IDS.S, { name: "second-ai", pinnedAt: "2026-12-10T10:02:00.000Z" });
  setupBoard([aiSpec, plainSpec]);

  const termView = await screen.findByTestId("terminal-screen-view");
  expect(termView.textContent).toContain("first-shell");
});
