// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  BoardEventSchema,
  ProjectGroupSchema,
  type AgentSummary,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ConversationHeaderBar } from "../../conversation/header/ConversationHeaderBar.tsx";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import { AgentRow } from "../tree/AgentRow.tsx";
import { buildTerminalTree } from "../tree/terminal-tree.ts";
import { createBoardStore } from "./board-store.ts";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const MIN = 60_000;
const P_ALPHA = "repo:1111111111111111";
const P_ZETA = "repo:2222222222222222";

function makeAgent(overrides: Readonly<Record<string, unknown>>): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: P_ALPHA,
    name: "agent-a",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: new Date(NOW_MS - 180 * MIN).toISOString(),
    lastActivityAt: new Date(NOW_MS - 3 * MIN).toISOString(),
    waitingOn: null,
    anomaly: null,
    activity: "Running tests",
    turnSeq: 1,
    ...overrides,
  });
}

function makeGroup(id: `repo:${string}`, name: string, agents: AgentSummary[]) {
  return ProjectGroupSchema.parse({ kind: "remote_repo", id, machineCode: null, name, agents });
}

afterEach(cleanup);

function rowText(agent: AgentSummary): string {
  const { container, unmount } = render(
    <ul role="tree">
      <AgentRow
        locale="zh-CN" agent={agent} isSidebar referenceNowMs={NOW_MS} isSelected={false} tabIndex={0}
        onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  const text = container.textContent;
  unmount();
  return text;
}

it("#1125 does not judge silent agents itself, whatever stallMinutes the snapshot carries", () => {
  const store = createBoardStore();
  const silent = makeAgent({ lastActivityAt: new Date(NOW_MS - 30 * MIN).toISOString() });
  for (const [seq, threshold] of [[1, {}], [2, { stallMinutes: 15 }], [3, {}]] as const) {
    store.applyEvent(
      BoardEventSchema.parse({
        kind: "snapshot", seq, serverTime: new Date(NOW_MS).toISOString(),
        reason: seq === 1 ? "initial" : "resync", ...threshold, projects: [makeGroup(P_ALPHA, "alpha", [silent])],
      }),
    );
    const shown = store.getSnapshot().projects[0]?.agents[0];
    expect(shown?.anomaly).toBeNull();
    expect(shown === undefined ? "" : rowText(shown)).toContain("30 分钟前");
    expect(shown === undefined ? "停住" : rowText(shown)).not.toContain("停住");
  }
});

it("#1125 applies agent_activity lastActivityAt/waitingOn/anomaly updates and re-sorts when anomaly changes", () => {
  const store = createBoardStore();
  const alphaAgent = makeAgent({ id: "m1:t1", terminalId: "m1:t1", projectId: P_ALPHA, name: "alpha-normal" });
  const zetaAgent = makeAgent({ id: "m1:t2", terminalId: "m1:t2", projectId: P_ZETA, name: "zeta-worker" });
  store.applyEvent(
    BoardEventSchema.parse({
      kind: "snapshot", seq: 1, serverTime: new Date(NOW_MS).toISOString(), reason: "initial",
      projects: [makeGroup(P_ALPHA, "alpha", [alphaAgent]), makeGroup(P_ZETA, "zeta", [zetaAgent])],
    }),
  );
  expect(store.getSnapshot().projects.map((p) => p.name)).toEqual(["alpha", "zeta"]);

  const stalledSince = new Date(NOW_MS - 30 * MIN).toISOString();
  store.applyEvent(
    BoardEventSchema.parse({
      kind: "agent_activity", seq: 1, serverTime: new Date(NOW_MS + 1000).toISOString(),
      agentId: "m1:t2", activity: "Waiting", lastActivityAt: stalledSince,
      waitingOn: { kind: "merge_queue", prNumber: 42, position: 2, since: stalledSince },
      anomaly: { kind: "stalled", since: stalledSince },
    }),
  );
  const after = store.getSnapshot();
  expect(after.projects.map((p) => p.name)).toEqual(["zeta", "alpha"]);
  expect(after.projects[0]?.agents[0]?.lastActivityAt).toBe(stalledSince);
  expect(after.projects[0]?.agents[0]?.waitingOn).toEqual({
    kind: "merge_queue", prNumber: 42, position: 2, since: stalledSince,
  });
  expect(after.projects[0]?.agents[0]?.anomaly).toEqual({ kind: "stalled", since: stalledSince });
});

it("#1125 marks only the agents the server says are stalled and bubbles their project first", () => {
  const stalledIso = new Date(NOW_MS - 25 * MIN).toISOString();
  const mergeWaiting = makeAgent({
    id: "m1:t1", terminalId: "m1:t1", projectId: P_ALPHA, name: "alpha-merge", lastActivityAt: stalledIso,
    waitingOn: { kind: "merge_queue", prNumber: 7, position: null, since: stalledIso },
  });
  const childrenWaiting = makeAgent({
    id: "m1:t2", terminalId: "m1:t2", projectId: P_ALPHA, name: "alpha-children", lastActivityAt: stalledIso,
    waitingOn: { kind: "children", count: 1, names: ["w1"], since: stalledIso },
  });
  const silentWorker = makeAgent({
    id: "m1:t3", terminalId: "m1:t3", projectId: P_ZETA, name: "zeta-stalled", lastActivityAt: stalledIso,
  });
  const stalledWorker: AgentSummary = { ...silentWorker, anomaly: { kind: "stalled", since: stalledIso } };
  const order = (worker: AgentSummary): string[] =>
    buildTerminalTree([makeGroup(P_ALPHA, "alpha", [mergeWaiting, childrenWaiting]), makeGroup(P_ZETA, "zeta", [worker])])
      .map((s) => s.project.name);

  expect(rowText(mergeWaiting)).not.toContain("停住");
  expect(rowText(childrenWaiting)).not.toContain("停住");
  expect(rowText(silentWorker)).not.toContain("停住");
  expect(rowText(stalledWorker)).toContain("停住 25 分钟");
  expect(order(silentWorker)).toEqual(["alpha", "zeta"]);
  expect(order(stalledWorker)).toEqual(["zeta", "alpha"]);
});

it("#1125/#1153 formats relative activity with short single-unit copy across minutes, hours, and days", () => {
  expect(formatRelativeActivity("zh-CN", new Date(NOW_MS - 10_000).toISOString(), NOW_MS)).toBe("刚刚");
  expect(formatRelativeActivity("en", new Date(NOW_MS - 10_000).toISOString(), NOW_MS)).toBe("just now");
  expect(formatRelativeActivity("zh-CN", new Date(NOW_MS - 6 * MIN).toISOString(), NOW_MS)).toBe("6 分钟前");
  expect(formatRelativeActivity("en", new Date(NOW_MS - 6 * MIN).toISOString(), NOW_MS)).toBe("6m ago");
  expect(formatRelativeActivity("zh-CN", new Date(NOW_MS - 90 * MIN).toISOString(), NOW_MS)).toBe("1 小时前");
  expect(formatRelativeActivity("en", new Date(NOW_MS - 90 * MIN).toISOString(), NOW_MS)).toBe("1h ago");
  expect(formatRelativeActivity("zh-CN", new Date(NOW_MS - (17 * 60 + 57) * MIN).toISOString(), NOW_MS)).toBe("17 小时前");
  expect(formatRelativeActivity("en", new Date(NOW_MS - (17 * 60 + 57) * MIN).toISOString(), NOW_MS)).toBe("17h ago");
  expect(formatRelativeActivity("zh-CN", new Date(NOW_MS - 2 * 24 * 60 * MIN).toISOString(), NOW_MS)).toBe("2 天前");
  expect(formatRelativeActivity("en", new Date(NOW_MS - 2 * 24 * 60 * MIN).toISOString(), NOW_MS)).toBe("2d ago");
});

it("#1125 shows single-line truncated waiting/anomaly text in ConversationHeaderBar and mutes when disconnected", () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stalledIso = new Date(NOW_MS - 30 * MIN).toISOString();
  const stalledAgent = makeAgent({ lastActivityAt: stalledIso, anomaly: { kind: "stalled", since: stalledIso } });
  const { rerender } = render(
    <QueryClientProvider client={queryClient}>
      <ConversationHeaderBar
        locale="zh-CN" agent={stalledAgent} referenceNowMs={NOW_MS}
        manualTerminalMode={false} onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
      />
    </QueryClientProvider>,
  );
  const meta = screen.getByTestId("conversation-header-waiting-or-anomaly");
  expect(meta.textContent).toBe("停住 30 分钟");
  expect(meta.classList.contains("truncate")).toBe(true);
  expect(meta.classList.contains("text-text-muted") || meta.classList.contains("text-text-secondary")).toBe(true);
  expect(meta.classList.contains("text-status-waiting-fg")).toBe(false);
  expect(meta.classList.contains("bg-warning-badge-bg")).toBe(false);

  rerender(
    <QueryClientProvider client={queryClient}>
      <ConversationHeaderBar
        locale="en"
        agent={makeAgent({
          waitingOn: { kind: "merge_queue", prNumber: 42, position: 2, since: new Date(NOW_MS - 180 * MIN).toISOString() },
        })}
        referenceNowMs={NOW_MS} isDisconnected
        manualTerminalMode={false} onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
      />
    </QueryClientProvider>,
  );
  const waitingMeta = screen.getByTestId("conversation-header-waiting-or-anomaly");
  expect(waitingMeta.textContent).toBe("Waiting to merge #42, #2 in queue, 3h");
  expect(waitingMeta.classList.contains("text-text-muted")).toBe(true);
});
