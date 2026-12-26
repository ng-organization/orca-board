// @vitest-environment happy-dom
import {
  BoardEventSchema,
  type AgentSummary,
  type ConversationEvent,
  type PlainTerminalSummary,
  type ProjectGroup,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
} from "../../testing/conversation/board-conversation-test-fixture.ts";
import type { EventStreamAdapter } from "../state/event-stream.ts";
import { ProjectSection } from "./ProjectSection.tsx";
import { buildTerminalTree } from "./terminal-tree.ts";

const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const PROJECT_ID = "local:m1:1111222233334444";
const PROJECT_NAME = "demo-harbor";

const minutesAgo = (minutes: number): string =>
  new Date(NOW_MS - minutes * 60_000).toISOString();

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function makeAgent(
  idSuffix: string,
  overrides: Partial<AgentSummary> = {},
): AgentSummary {
  const id = `m1:${idSuffix}`;
  const base = {
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: `worker-${idSuffix}`,
    provider: "claude_code" as const,
    statusSince: minutesAgo(30),
    lastActivityAt: minutesAgo(2),
    waitingOn: null,
    anomaly: null,
    activity: "Running checks",
    turnSeq: 2,
    conversationSeq: 2,
    parentTerminalId: null,
    roleLabel: "worker.simple",
    groupLabel: null,
  };
  if (overrides.status === "waiting") {
    return {
      ...base,
      ...overrides,
      status: "waiting",
      waitingKind: overrides.waitingKind ?? "approval",
    };
  }
  return {
    ...base,
    ...overrides,
    status: overrides.status ?? "idle",
    waitingKind: null,
  };
}

function makePlain(idSuffix: string): PlainTerminalSummary {
  return {
    id: `m1:${idSuffix}`,
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: `shell-${idSuffix}`,
    command: "zsh",
    title: null,
    startedAt: minutesAgo(40),
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
  };
}

function makeProject(
  agents: readonly AgentSummary[],
  terminals: readonly PlainTerminalSummary[] = [],
): ProjectGroup {
  return {
    kind: "local",
    id: PROJECT_ID,
    machineCode: "m1",
    name: PROJECT_NAME,
    agents: [...agents],
    ...(terminals.length > 0 ? { terminals: [...terminals] } : {}),
  };
}

function readHeaderCountArea(projectId: string): {
  readonly visibleText: string;
  readonly accessibleText: string;
  readonly spinners: readonly SVGSVGElement[];
} {
  const header = screen.getByTestId(`project-row-${projectId}`);
  const rightGroup = header.querySelector("span.ml-auto");
  if (!(rightGroup instanceof HTMLElement)) {
    throw new Error(`Missing right-side summary area in project-row-${projectId}`);
  }
  const countNode = [...rightGroup.children].find(
    (child) => child.getAttribute("data-testid") !== `project-waiting-mark-${projectId}`,
  );
  if (!(countNode instanceof HTMLElement)) {
    throw new Error(`Missing count node in project-row-${projectId}`);
  }

  const visibleClone = countNode.cloneNode(true);
  if (visibleClone instanceof Element) {
    for (const hidden of visibleClone.querySelectorAll('.sr-only, [aria-hidden="true"], [hidden]')) {
      hidden.remove();
    }
  }
  const visibleText = (visibleClone.textContent ?? "").replace(/\s+/gu, " ").trim();

  const ariaLabel =
    countNode.getAttribute("aria-label") ??
    countNode.querySelector("[aria-label]")?.getAttribute("aria-label") ??
    "";
  const accessibleText = [ariaLabel, countNode.textContent.replace(/\s+/gu, " ").trim()]
    .filter((part) => part.length > 0)
    .join(" ");

  const spinners = [...countNode.querySelectorAll("svg")].filter(
    (svg) => svg.classList.contains("animate-spin"),
  );
  return { visibleText, accessibleText, spinners };
}

function countSpinningRows(projectId: string): number {
  const section = screen.getByTestId(`project-section-${projectId}`);
  return section.querySelectorAll('[role="treeitem"][data-terminal-id] [data-status-dot="working"] svg.animate-spin').length;
}

function parseWorkingNumber(visibleText: string): number {
  const pairMatch = /^(\d+)\s*\/\s*(\d+)$/u.exec(visibleText);
  if (pairMatch?.[1] !== undefined) return Number.parseInt(pairMatch[1], 10);
  if (/^\d+$/u.test(visibleText)) return 0;
  throw new Error(`Unexpected project count text: "${visibleText}"`);
}

function renderSection(options: {
  readonly locale?: Locale;
  readonly expanded?: boolean;
  readonly agents: readonly AgentSummary[];
  readonly terminals?: readonly PlainTerminalSummary[];
}): void {
  setViewport(1280, 800);
  const sections = buildTerminalTree([makeProject(options.agents, options.terminals)]);
  const section = sections[0];
  if (section === undefined) throw new Error("Expected one project tree section");
  render(
    <ProjectSection
      locale={options.locale ?? "zh-CN"}
      section={section}
      isSidebar
      isProjectExpanded={options.expanded ?? true}
      expandedToggleIds={new Set()}
      referenceNowMs={NOW_MS}
      selectedAgentId={null}
      selectedTerminalId={null}
      onToggleProject={() => undefined}
      onTogglePlainGroup={() => undefined}
      onSelectAgent={() => undefined}
      onMarkReadAgent={() => undefined}
      onSelectTerminal={() => undefined}
    />,
  );
}

// 后台命令口径（idle/done 但仍有未结束后台命令时算处理中）由后端统一计算后下发 status: "working"，
// 端到端链路验证见 apps/server/src/testing/project-working-count.e2e.test.ts。
const ALL_STATUS_CASES: readonly {
  readonly id: string;
  readonly label: string;
  readonly expectedWorkingDelta: 0 | 1;
  readonly agent: AgentSummary;
}[] = [
  {
    id: "w1",
    label: "正常处理中（无异常、无等待对象）",
    expectedWorkingDelta: 1,
    agent: makeAgent("w1", { status: "working", anomaly: null, waitingOn: null }),
  },
  {
    id: "w2",
    label: "正在处理且 waitingOn=children（不能拿 waitingOn 当判断）",
    expectedWorkingDelta: 1,
    agent: makeAgent("w2", {
      status: "working",
      roleLabel: "lead",
      anomaly: null,
      waitingOn: { kind: "children", count: 1, names: ["worker-w1"], since: minutesAgo(5) },
    }),
  },
  {
    id: "s1",
    label: "停住（working + stalled 异常）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("s1", {
      status: "working",
      lastActivityAt: minutesAgo(65),
      anomaly: { kind: "stalled", since: minutesAgo(65) },
    }),
  },
  {
    id: "q1",
    label: "额度已满（working + quota_exhausted 异常）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("q1", {
      status: "working",
      anomaly: { kind: "quota_exhausted", since: minutesAgo(10) },
    }),
  },
  {
    id: "a1",
    label: "卡在批准（working + approval_stuck 异常）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("a1", {
      status: "working",
      anomaly: { kind: "approval_stuck", since: minutesAgo(12) },
    }),
  },
  {
    id: "wt1",
    label: "等你（waiting）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("wt1", {
      status: "waiting",
      waitingKind: "approval",
      waitingOn: { kind: "owner", since: minutesAgo(3) },
    }),
  },
  {
    id: "nr1",
    label: "待查看（new_reply）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("nr1", { status: "new_reply" }),
  },
  {
    id: "id1",
    label: "完成（idle）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("id1", { status: "idle" }),
  },
  {
    id: "er1",
    label: "出错（error）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("er1", { status: "error" }),
  },
  {
    id: "un1",
    label: "未知（unreported）不算处理中",
    expectedWorkingDelta: 0,
    agent: makeAgent("un1", { status: "unreported" }),
  },
];

describe("永远成立的规矩：标题上处理中的数，恒等于列表里圆环在转的 AI 行数", () => {
  it("混合全部状态时，标题前一个数等于圆环在转的行数，总数等于全部 AI 数", () => {
    const agents = ALL_STATUS_CASES.map((entry) => entry.agent);
    const expectedWorking = ALL_STATUS_CASES.reduce(
      (sum, entry) => sum + entry.expectedWorkingDelta,
      0,
    );
    renderSection({ agents, expanded: true });

    const count = readHeaderCountArea(PROJECT_ID);
    const spinningRows = countSpinningRows(PROJECT_ID);

    expect(count.visibleText).toBe(`${String(expectedWorking)} / ${String(agents.length)}`);
    expect(parseWorkingNumber(count.visibleText)).toBe(spinningRows);
    expect(count.spinners).toHaveLength(1);
    expect(count.spinners[0]?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("验收标准第 1 条：每种状态各一个，逐条确认算不算处理中", () => {
  it.each(ALL_STATUS_CASES)("$label", ({ expectedWorkingDelta, agent }) => {
    const companionDone = makeAgent("base-done", { status: "idle" });
    renderSection({ agents: [agent, companionDone], expanded: true });

    const count = readHeaderCountArea(PROJECT_ID);
    const expectedText = expectedWorkingDelta === 1 ? "1 / 2" : "2";
    expect(count.visibleText).toBe(expectedText);
    expect(count.spinners).toHaveLength(expectedWorkingDelta);
    expect(parseWorkingNumber(count.visibleText)).toBe(countSpinningRows(PROJECT_ID));
  });

  it("没有 AI、只有普通终端时，照旧显示「N 个普通终端」，不出现转圈图标", () => {
    renderSection({ agents: [], terminals: [makePlain("p1"), makePlain("p2")], expanded: true });

    const count = readHeaderCountArea(PROJECT_ID);
    expect(count.visibleText).toBe("2 个普通终端");
    expect(count.spinners).toHaveLength(0);
  });
});

describe("验收标准第 6、7 条：屏幕只留图标和数字，读屏念得到「处理中」和两个数", () => {
  it.each([
    { locale: "zh-CN" as const, workingWord: t("zh-CN", "board.status_working") },
    { locale: "en" as const, workingWord: t("en", "board.status_working") },
  ])("$locale：屏幕上只有数字与斜杠，读屏含「$workingWord」和两个数，不单独念图标", ({ locale, workingWord }) => {
    renderSection({
      locale,
      agents: [
        makeAgent("a", { status: "working" }),
        makeAgent("b", { status: "working" }),
        makeAgent("c", { status: "idle" }),
      ],
    });

    const count = readHeaderCountArea(PROJECT_ID);
    expect(count.visibleText).toBe("2 / 3");
    expect(count.accessibleText).toContain(workingWord);
    expect(count.accessibleText).toContain("2");
    expect(count.accessibleText).toContain("3");
    expect(count.spinners).toHaveLength(1);
    expect(count.spinners[0]?.getAttribute("aria-hidden")).toBe("true");
  });

  it("一个都没在处理中时，只写总数，不写「0 / N」，也不画转圈图标", () => {
    renderSection({
      agents: [
        makeAgent("d1", { status: "idle" }),
        makeAgent("d2", { status: "waiting", waitingKind: "approval" }),
        makeAgent("d3", { status: "working", anomaly: { kind: "stalled", since: minutesAgo(70) } }),
      ],
    });

    const count = readHeaderCountArea(PROJECT_ID);
    expect(count.visibleText).toBe("3");
    expect(count.visibleText).not.toContain("0 /");
    expect(count.spinners).toHaveLength(0);
  });
});

describe("验收标准第 2、3、4 条：不刷新实时跟着变、停住减数、收起展开一致", () => {
  function mountLiveBoard(initialAgents: readonly AgentSummary[]) {
    const credentialStore = createBrowserCredentialStore(createMemoryStorage());
    credentialStore.write("tok-owner");
    const boardStream = new QueueStream<Segment3BoardEvent>();
    const convStream = new QueueStream<ConversationEvent>();
    const apiBundle = createBoardApiClient({
      baseUrl: globalThis.location.origin,
      getToken: () => credentialStore.read(),
      fetch: createFakeSeg3Fetch(
        { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
        convStream,
      ),
    });
    const eventStreamAdapter: EventStreamAdapter = {
      subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
    };
    const conversationStreamAdapter: ConversationStreamAdapter = {
      subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
    };
    boardStream.push(
      BoardEventSchema.parse({
        kind: "snapshot",
        reason: "initial",
        seq: 1,
        serverTime: NOW_ISO,
        projects: [makeProject(initialAgents)],
      }),
    );
    setViewport(1280, 800);
    render(
      <BoardApp
        apiBundle={apiBundle}
        eventStreamAdapter={eventStreamAdapter}
        conversationStreamAdapter={conversationStreamAdapter}
        credentialStore={credentialStore}
        initialLocale="zh-CN"
        now={() => NOW_MS}
        locationHistory={{
          location: { pathname: "/", search: "", hash: "" },
          history: { replaceState: () => undefined },
        }}
      />,
    );
    return (event: Segment3BoardEvent) => {
      boardStream.push(event);
    };
  }

  it("状态变化与停住标记到达后，不刷新页面两个数跟着变；收起与展开数一样", async () => {
    const pushEvent = mountLiveBoard([
      makeAgent("live-1", { status: "working" }),
      makeAgent("live-2", { status: "working" }),
      makeAgent("live-3", { status: "idle" }),
    ]);

    await waitFor(() => {
      expect(readHeaderCountArea(PROJECT_ID).visibleText).toBe("2 / 3");
    });

    const user = userEvent.setup();
    const header = screen.getByTestId(`project-row-${PROJECT_ID}`);
    const toggle = within(header).getByRole("button", { name: new RegExp(PROJECT_NAME, "u") });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await user.click(toggle);
    await waitFor(() => {
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    });
    expect(readHeaderCountArea(PROJECT_ID).visibleText).toBe("2 / 3");
    expect(countSpinningRows(PROJECT_ID)).toBe(2);

    pushEvent(
      BoardEventSchema.parse({
        kind: "agent_activity",
        seq: 1,
        serverTime: NOW_ISO,
        agentId: "m1:live-1",
        activity: "Still quiet",
        lastActivityAt: minutesAgo(65),
        anomaly: { kind: "stalled", since: minutesAgo(65) },
      }),
    );

    await waitFor(() => {
      expect(readHeaderCountArea(PROJECT_ID).visibleText).toBe("1 / 3");
      expect(countSpinningRows(PROJECT_ID)).toBe(1);
    });

    pushEvent(
      BoardEventSchema.parse({
        kind: "agent_upserted",
        seq: 2,
        serverTime: NOW_ISO,
        project: {
          kind: "local",
          id: PROJECT_ID,
          machineCode: "m1",
          name: PROJECT_NAME,
        },
        agent: makeAgent("live-2", {
          status: "idle",
          waitingKind: null,
          statusSince: NOW_ISO,
          turnSeq: 3,
        }),
      }),
    );

    await waitFor(() => {
      const count = readHeaderCountArea(PROJECT_ID);
      expect(count.visibleText).toBe("3");
      expect(count.spinners).toHaveLength(0);
      expect(countSpinningRows(PROJECT_ID)).toBe(0);
    });
  });
});
