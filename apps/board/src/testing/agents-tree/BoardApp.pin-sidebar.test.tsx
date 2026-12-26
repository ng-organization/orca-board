// @vitest-environment happy-dom
// #564 -> #647（决定第 75、81、83、93 条）前端单元测试：
// - 置顶/取消置顶发 POST /api/terminals/{terminalId}/pin 并响应推送；
// - 置顶不另分一组（无 pinned-section，项目前无独立置顶行），含置顶项的项目整块排最上并自动展开，
//   项目名与被置顶对话/普通终端名旁各带图钉，项目内按最早 pinnedAt（同时间按 id）置顶且保持团队树层次，
//   被置顶的普通终端无需展开普通终端折叠行即可直接可见并点开；
// - 打开看板默认点开最早置顶的对话或普通终端，手动切换后收到新置顶推送不再拉回；
// - 置顶的终端全部移除后不留空行，项目头图钉随之消失。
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
  PROJECT_P,
  shapeOf,
  spec,
  standardSet,
  teamShape,
  waitForSidebar,
  withChanges,
  type TermSpec,
} from "./team-tree-test-fixture.ts";

const SERVER_TIME = "2026-12-10T10:10:00.000Z";
const PIN_BTN_RE = /取消置顶|置顶|unpin|\bpin\b/iu;

const PinBodySchema = z.object({ pinned: z.boolean() });

interface PinRequest {
  readonly terminalId: string;
  readonly pinned: boolean;
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  globalThis.sessionStorage.clear();
});

function buildProjectJson(projectId: string, projectName: string, specs: readonly TermSpec[]) {
  return {
    kind: "local" as const,
    id: projectId,
    machineCode: "m1" as const,
    name: projectName,
    agents: specs
      .filter((s) => s.projectId === projectId && s.ai)
      .map((s) => ({
        id: s.id, terminalId: s.id, machineCode: "m1", machineLabel: null, projectId,
        name: s.name, provider: "claude_code", status: s.status ?? "idle",
        waitingKind: s.status === "waiting" ? "answer" : null,
        statusSince: "2026-12-10T10:00:00.000Z", activity: "Ready", turnSeq: 2, conversationSeq: 2,
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
    terminals: specs
      .filter((s) => s.projectId === projectId && !s.ai)
      .map((s) => ({
        id: s.id, machineCode: "m1", machineLabel: null, projectId, name: s.name,
        command: "bash", title: null, startedAt: "2026-12-10T09:50:00.000Z",
        parentTerminalId: s.parent, roleLabel: s.role, groupLabel: s.group,
        ...(s.pinnedAt !== undefined ? { pinnedAt: s.pinnedAt } : {}),
      })),
  };
}

function makeSnapshot(specs: readonly TermSpec[]): Segment3BoardEvent {
  const projectNames: Readonly<Record<string, string>> = {
    [PROJECT_A]: "z-team",
    [PROJECT_P]: "a-unpinned",
  };
  const projectIds = [...new Set(specs.map((s) => s.projectId))];
  return Segment3BoardEventSchema.parse({
    kind: "snapshot",
    reason: "initial",
    seq: 1,
    serverTime: SERVER_TIME,
    projects: projectIds.map((id) => buildProjectJson(id, projectNames[id] ?? id, specs)),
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

function readProjectPinLayout(projectId: string): {
  readonly hasPinnedSection: boolean;
  readonly rowsBeforeFirstProject: number;
  readonly projectOrder: readonly string[];
  readonly hasProjectPinIcon: boolean;
  readonly rowIds: readonly string[];
  readonly pinnedRowIds: readonly string[];
  readonly blankRowCount: number;
} {
  const sidebar = screen.getByTestId("sidebar-project-list");
  const sections = [...sidebar.querySelectorAll<HTMLElement>('[data-testid^="project-section-"]')];
  const firstProject = sections[0] ?? null;
  const rowsBeforeFirstProject = firstProject === null
    ? 0
    : [...sidebar.querySelectorAll("[data-terminal-id]")].filter(
        (el) => Boolean(el.compareDocumentPosition(firstProject) & Node.DOCUMENT_POSITION_FOLLOWING) && !el.contains(firstProject),
      ).length;
  const section = within(sidebar).getByTestId(`project-section-${projectId}`);
  const header = within(section).getByTestId(`project-row-${projectId}`);
  const rows = [...section.querySelectorAll<HTMLElement>("[data-terminal-id]")];
  const rowIds = rows.map((el) => el.getAttribute("data-terminal-id") ?? "").filter((id) => id.length > 0);
  const pinnedRowIds = rows
    .filter((el) => el.querySelector("[data-pin-icon]") !== null)
    .map((el) => el.getAttribute("data-terminal-id") ?? "");
  const blankRowCount = [...section.querySelectorAll('li, [role="treeitem"]')].filter(
    (el) => el.textContent.trim() === "" && (el.getAttribute("aria-label") ?? "").trim() === "",
  ).length;
  return {
    hasPinnedSection: document.querySelector('[data-testid="pinned-section"]') !== null,
    rowsBeforeFirstProject,
    projectOrder: sections.map((s) => s.getAttribute("data-project-name") ?? ""),
    hasProjectPinIcon: header.querySelector("[data-pin-icon]") !== null,
    rowIds,
    pinnedRowIds,
    blankRowCount,
  };
}

it("#564-1 置顶与取消置顶请求：左栏 AI 和普通终端点置顶按钮会发 POST /api/terminals/{terminalId}/pin", async () => {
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

it("#564-2（决定第 75、81、83、93 条）置顶不另分一组、整块项目排最上自动展开、团队树层次保留且置顶普通终端直接可见可点开", async () => {
  const unpinnedOtherProject = spec("U", "m1:t90", { projectId: PROJECT_P, name: "unpinned-alpha" });
  const pinnedPlain = spec("P", "m1:t30", { ai: false, name: "ops-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const unpinnedPlain = spec("P2", "m1:t31", { ai: false, name: "bg-shell" });
  const teamSpecs = withChanges(standardSet(), {
    W1: { pinnedAt: "2026-12-10T10:02:00.000Z" },
    L2: { pinnedAt: "2026-12-10T10:01:00.000Z" },
  });
  const projectASpecs = [...teamSpecs, pinnedPlain, unpinnedPlain];
  setupPinBoard([unpinnedOtherProject, ...projectASpecs]);

  await screen.findByTestId("sidebar-project-list");
  await waitFor(() => {
    const layout = readProjectPinLayout(PROJECT_A);
    expect(layout.hasPinnedSection).toBe(false);
    expect(layout.rowsBeforeFirstProject).toBe(0);
    expect(layout.projectOrder).toEqual(["z-team", "a-unpinned"]);
    expect(layout.hasProjectPinIcon).toBe(true);
    expect(layout.pinnedRowIds).toEqual([IDS.L2, IDS.W1, "m1:t30"]);
    expect(layout.blankRowCount).toBe(0);
  });

  const unpinnedHeader = within(screen.getByTestId("sidebar-project-list")).getByTestId(`project-row-${PROJECT_P}`);
  expect(unpinnedHeader.querySelector("[data-pin-icon]")).toBeNull();
  expect(unpinnedHeader.querySelector('[aria-expanded="false"]')).not.toBeNull();

  expect(...shapeOf(PROJECT_A, projectASpecs)).toEqual({
    ...teamShape({ q: true, s: true }),
    "ops-shell": [1, null],
    "toggle@project": [1, null],
  });

  const user = userEvent.setup();
  const pinnedPlainBtn = within(screen.getByTestId("plain-terminal-row-m1:t30")).getByRole("button", { name: /查看终端 ops-shell 的画面/u });
  await user.click(pinnedPlainBtn);
  await screen.findByTestId("terminal-screen-view");
  expect(screen.getByTestId("terminal-screen-view").textContent).toContain("ops-shell");
});

it("#564-3 默认点开与返回/切走不被拉回：首次快照有置顶自动点开第一个，切走后后续更早置顶推送排到第一行但不再拉回", async () => {
  const firstAi = spec("S", IDS.S, { name: "pinned-first", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const otherAi = spec("Q", IDS.Q, { name: "manual-other" });
  const latePinnedAi = spec("L1", IDS.L1, { name: "late-pinned" });
  const { boardStream } = setupPinBoard([firstAi, otherAi, latePinnedAi]);

  await screen.findByTestId("conversation-view");
  expect(screen.getByTestId("conversation-view").textContent).toContain("pinned-first");

  const user = userEvent.setup();
  const sidebar = screen.getByTestId("sidebar-project-list");
  await user.click(within(sidebar).getByTestId(`agent-open-${IDS.Q}`));
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain("manual-other");
  });

  const projectSummary = { kind: "local" as const, id: PROJECT_A, machineCode: "m1" as const, name: "z-team" };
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
    const layout = readProjectPinLayout(PROJECT_A);
    expect(layout.rowIds.slice(0, 2)).toEqual([IDS.L1, IDS.S]);
    expect(layout.pinnedRowIds).toEqual([IDS.L1, IDS.S]);
  });
  expect(screen.getByTestId("conversation-view").textContent).toContain("manual-other");
});

it("#564-4 终端移除与空态清理：收到 agent_removed 和 terminal_removed 后置顶项立刻去掉且不留空行，清空后项目头图钉消失", async () => {
  const aiSpec = spec("S", IDS.S, { name: "pinned-ai", pinnedAt: "2026-12-10T10:01:00.000Z" });
  const plainSpec = spec("P", "m1:t30", { ai: false, name: "pinned-shell", pinnedAt: "2026-12-10T10:02:00.000Z" });
  const extraAi = spec("Q", IDS.Q, { name: "stay-alive-ai" });
  const { boardStream } = setupPinBoard([aiSpec, plainSpec, extraAi]);

  await waitFor(() => {
    const layout = readProjectPinLayout(PROJECT_A);
    expect(layout.hasProjectPinIcon).toBe(true);
    expect(layout.pinnedRowIds).toEqual([IDS.S, "m1:t30"]);
    expect(layout.blankRowCount).toBe(0);
  });

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "agent_removed", seq: 2, serverTime: "2026-12-10T10:11:00.000Z", projectId: PROJECT_A, agentId: IDS.S,
    }),
  );
  await waitFor(() => {
    const layout = readProjectPinLayout(PROJECT_A);
    expect(layout.hasProjectPinIcon).toBe(true);
    expect(layout.pinnedRowIds).toEqual(["m1:t30"]);
    expect(layout.blankRowCount).toBe(0);
  });

  boardStream.push(
    Segment3BoardEventSchema.parse({
      kind: "terminal_removed", seq: 3, serverTime: "2026-12-10T10:12:00.000Z", projectId: PROJECT_A, terminalId: "m1:t30",
    }),
  );
  await waitFor(() => {
    const layout = readProjectPinLayout(PROJECT_A);
    expect(layout.hasProjectPinIcon).toBe(false);
    expect(layout.pinnedRowIds).toEqual([]);
    expect(layout.blankRowCount).toBe(0);
  });
});
