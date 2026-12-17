// @vitest-environment happy-dom
// #564 前端验收测试（快速单元测试）：
// #564-1 钉住/取消钉住发 POST /api/terminals/{terminalId}/pin 并响应推送；
// #564-2 钉住区排在左栏最上面、按 pinnedAt 从早到晚（同时间按 id），团队树原位置完整保留、收起项目照常显示可点开；
// #564-3 打开看板默认点开钉住区第一个（AI 或普通终端），无钉住不默认点开，手动切换或返回后不再被拉回；
// #564-4 钉住的终端被移除后钉住区立刻消失不留空行，全部移除后不显示钉住区。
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
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
} from "../conversation/board-conversation-test-fixture.ts";
import {
  IDS,
  PROJECT_A,
  shapeOf,
  spec,
  standardSet,
  teamShape,
  waitForSidebar,
  withChanges,
  type TermSpec,
} from "./team-tree-test-fixture.ts";

const SERVER_TIME = "2026-12-10T10:10:00.000Z";
const PIN_BTN_RE = /取消钉住|钉住|unpin|\bpin\b/iu;
const PIN_SECTION_RE = /钉住|pinned/iu;
const EXCLUDE_OPEN_RE = /取消钉住|钉住|unpin|\bpin\b|改名|重命名|rename|已读|mark.*read/iu;

const PinBodySchema = z.object({ pinned: z.boolean() });

interface PinRequest {
  readonly terminalId: string;
  readonly pinned: boolean;
}

afterEach(() => {
  cleanup();
});

function buildProjectJson(specs: readonly TermSpec[]) {
  return {
    kind: "local" as const,
    id: PROJECT_A,
    machineCode: "m1" as const,
    name: "alpha-team",
    agents: specs
      .filter((s) => s.ai)
      .map((s) => ({
        id: s.id, terminalId: s.id, machineCode: "m1", machineLabel: null, projectId: PROJECT_A,
        name: s.name, provider: "claude_code", status: s.status ?? "idle",
        waitingKind: s.status === "waiting" ? "answer" : null,
        statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
    terminals: specs
      .filter((s) => !s.ai)
      .map((s) => ({
        id: s.id, machineCode: "m1", machineLabel: null, projectId: PROJECT_A, name: s.name,
        command: "bash", title: null, startedAt: "2026-12-10T09:50:00.000Z",
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
  };
}

function makeSnapshot(specs: readonly TermSpec[]): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot",
    reason: "initial",
    seq: 1,
    serverTime: SERVER_TIME,
    projects: [buildProjectJson(specs)],
  });
}

function setupPinBoard(initialSpecs: readonly TermSpec[]) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const pinRequests: PinRequest[] = [];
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
    return baseFetch(req);
  };
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: fetchWithPin,
  });
  const eventStreamAdapter: EventStreamAdapter = { subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) };
  const conversationStreamAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const terminalScreenStreamAdapter: TerminalScreenStreamAdapter = { watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={apiBundle} eventStreamAdapter={eventStreamAdapter}
      conversationStreamAdapter={conversationStreamAdapter} terminalScreenStreamAdapter={terminalScreenStreamAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN" now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot(initialSpecs));
  return { boardStream, pinRequests };
}

function readSidebarPinned(): {
  readonly ids: readonly string[];
  readonly hasHeader: boolean;
  readonly blankRowCount: number;
} {
  const sidebar = document.querySelector("aside.board-sidebar");
  const firstProject = sidebar?.querySelector('[data-testid^="project-section-"]') ?? null;
  if (sidebar === null || firstProject === null) {
    return { ids: [], hasHeader: false, blankRowCount: 0 };
  }
  const beforeProject = (el: Element): boolean =>
    Boolean(el.compareDocumentPosition(firstProject) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    !el.contains(firstProject);
  const rows = [...sidebar.querySelectorAll("[data-terminal-id]")].filter((el) => {
    if (!beforeProject(el)) return false;
    const parentRow = el.parentElement?.closest("[data-terminal-id]") ?? null;
    return parentRow === null || !sidebar.contains(parentRow);
  });
  const ids = rows
    .map((el) => el.getAttribute("data-terminal-id") ?? "")
    .filter((id) => id.length > 0);
  const hasHeader = [...sidebar.querySelectorAll("*")].some((el) => {
    if (!beforeProject(el) || el.closest('[data-terminal-id], [role="tablist"], [data-testid="sidebar-header"]') !== null) {
      return false;
    }
    const label = (el.getAttribute("aria-label") ?? "").trim();
    const text = el.textContent.trim();
    const isHeadingOrLeaf = el.matches('h1, h2, h3, h4, h5, h6, [role="heading"]') || el.childElementCount === 0;
    return (label.length > 0 && PIN_SECTION_RE.test(label)) || (isHeadingOrLeaf && PIN_SECTION_RE.test(text));
  });
  const blankRowCount = [...sidebar.querySelectorAll('li, [role="treeitem"], [role="listitem"]')].filter((el) => {
    if (!beforeProject(el) || el.closest('[role="tablist"]') !== null) return false;
    return el.textContent.trim() === "" && (el.getAttribute("aria-label") ?? "").trim() === "";
  }).length;
  return { ids, hasHeader, blankRowCount };
}

function findPinnedOpenButton(terminalId: string): HTMLElement {
  const sidebar = document.querySelector("aside.board-sidebar");
  const firstProject = sidebar?.querySelector('[data-testid^="project-section-"]') ?? null;
  if (sidebar === null || firstProject === null) {
    throw new Error("sidebar or project section missing");
  }
  const row = [...sidebar.querySelectorAll(`[data-terminal-id="${terminalId}"]`)].find(
    (el) => Boolean(el.compareDocumentPosition(firstProject) & Node.DOCUMENT_POSITION_FOLLOWING) && !el.contains(firstProject),
  );
  if (!(row instanceof HTMLElement)) {
    throw new Error(`pinned row ${terminalId} not found`);
  }
  const target =
    row.querySelector('[data-testid^="agent-open-"]') ??
    row.querySelector(".plain-terminal-row") ??
    [...row.querySelectorAll("button")].find(
      (b) => !EXCLUDE_OPEN_RE.test((b.getAttribute("aria-label") ?? b.textContent).trim()),
    ) ??
    row;
  if (!(target instanceof HTMLElement)) {
    throw new Error(`open target not found in pinned row ${terminalId}`);
  }
  return target;
}

it("#564-1 钉住与取消钉住请求：左栏 AI 和普通终端点钉住按钮会发 POST /api/terminals/{terminalId}/pin", async () => {
  const plainSpec = spec("T", "m1:t30", { ai: false, name: "build-shell" });
  const specs = [spec("S", IDS.S, { name: "lead-ai" }), plainSpec];
  const { pinRequests } = setupPinBoard(specs);
  await waitForSidebar([PROJECT_A]);
  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");

  const aiRow = within(sidebar).getByTestId(`agent-row-${IDS.S}`);
  await user.click(within(aiRow).getByRole("button", { name: PIN_BTN_RE }));

  const plainToggle = within(sidebar).getByTestId(`plain-terminals-toggle-${PROJECT_A}`);
  await user.click(plainToggle);
  const plainRow = within(sidebar).getByTestId("plain-terminal-row-m1:t30");
  await user.click(within(plainRow).getByRole("button", { name: PIN_BTN_RE }));

  await waitFor(() => {
    expect(pinRequests).toEqual([
      { terminalId: IDS.S, pinned: true },
      { terminalId: "m1:t30", pinned: true },
    ]);
  });
});

it("#564-2 团队树原位置保留、排序与收起项目：按 pinnedAt 从早到晚（同时间按 id）排，项目树层次不拆散，收起项目仍可点开", async () => {
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "ops-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const teamSpecs = withChanges(standardSet(), {
    W1: { pinnedAt: "2026-12-10T10:02:00.000Z" },
    L2: { pinnedAt: "2026-12-10T10:01:00.000Z" },
  });
  const allSpecs = [...teamSpecs, plainSpec];
  setupPinBoard(allSpecs);
  await waitForSidebar([PROJECT_A]);

  expect(readSidebarPinned()).toEqual({
    ids: [IDS.L2, IDS.W1, "m1:t30"],
    hasHeader: true,
    blankRowCount: 0,
  });
  expect(...shapeOf(PROJECT_A, allSpecs)).toEqual({
    ...teamShape({ q: true, s: true }),
    "toggle@project": [1, null],
  });

  const user = userEvent.setup();
  const collapseBtn = within(screen.getByTestId("sidebar-project-list"))
    .getByTestId(`project-row-${PROJECT_A}`)
    .querySelector('[aria-expanded="true"]');
  expect(collapseBtn).toBeInstanceOf(HTMLElement);
  if (collapseBtn instanceof HTMLElement) await user.click(collapseBtn);

  expect(readSidebarPinned().ids).toEqual([IDS.L2, IDS.W1, "m1:t30"]);
  await user.click(findPinnedOpenButton("m1:t30"));
  await screen.findByTestId("terminal-screen-view");
  expect(screen.getByTestId("terminal-screen-view").textContent).toContain("ops-shell");
});

it("#564-3 默认点开与返回/切走不被拉回：首次快照有钉住自动点开第一个，切走或点返回后后续钉住推送不再拉回", async () => {
  const firstAi = spec("S", IDS.S, { name: "pinned-first", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const otherAi = spec("Q", IDS.Q, { name: "manual-other" });
  const latePinnedAi = spec("L1", IDS.L1, { name: "late-pinned" });
  const { boardStream } = setupPinBoard([firstAi, otherAi, latePinnedAi]);

  await screen.findByTestId("conversation-view");
  expect(screen.getByTestId("conversation-view").textContent).toContain("pinned-first");

  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");
  const projectToggle = within(sidebar).getByTestId(`project-row-${PROJECT_A}`).querySelector('[aria-expanded="false"]');
  if (projectToggle instanceof HTMLElement) await user.click(projectToggle);
  await user.click(within(sidebar).getByTestId(`agent-open-${IDS.Q}`));
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain("manual-other");
  });

  const projectSummary = { kind: "local" as const, id: PROJECT_A, machineCode: "m1" as const, name: "alpha-team" };
  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "agent_upserted",
      seq: 2,
      serverTime: "2026-12-10T10:11:00.000Z",
      project: projectSummary,
      agent: {
        id: IDS.L1, terminalId: IDS.L1, machineCode: "m1", machineLabel: null, projectId: PROJECT_A,
        name: "late-pinned", provider: "claude_code", status: "idle", waitingKind: null,
        statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
        parentTerminalId: null, roleLabel: null, groupLabel: null,
        pinnedAt: "2026-12-10T09:59:00.000Z",
      },
    }),
  );

  await waitFor(() => {
    expect(readSidebarPinned().ids).toEqual([IDS.L1, IDS.S]);
  });
  expect(screen.getByTestId("conversation-view").textContent).toContain("manual-other");
});

it("#564-4 终端移除与空态隐藏：收到 agent_removed 和 terminal_removed 后钉住区立刻去掉且不留空行，清空后不显示钉住区", async () => {
  const aiSpec = spec("S", IDS.S, { name: "pinned-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "pinned-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const extraAi = spec("Q", IDS.Q, { name: "stay-alive-ai" });
  const { boardStream } = setupPinBoard([aiSpec, plainSpec, extraAi]);

  await waitFor(() => {
    expect(readSidebarPinned()).toEqual({ ids: [IDS.S, "m1:t30"], hasHeader: true, blankRowCount: 0 });
  });

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "agent_removed", seq: 2, serverTime: "2026-12-10T10:11:00.000Z", projectId: PROJECT_A, agentId: IDS.S,
    }),
  );
  await waitFor(() => {
    expect(readSidebarPinned()).toEqual({ ids: ["m1:t30"], hasHeader: true, blankRowCount: 0 });
  });

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "terminal_removed", seq: 3, serverTime: "2026-12-10T10:12:00.000Z", projectId: PROJECT_A, terminalId: "m1:t30",
    }),
  );
  await waitFor(() => {
    expect(readSidebarPinned()).toEqual({ ids: [], hasHeader: false, blankRowCount: 0 });
  });
});
