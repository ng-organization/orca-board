// @vitest-environment happy-dom
import {
  AgentIdSchema,
  ProjectGroupSchema,
  type AgentStatus,
  type ProjectGroup,
  type ProjectId,
} from "@orca-board/contract";
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoOpenFirstPinned } from "../../conversation/pin/pinned-items.ts";
import { buildTerminalTree } from "../tree/terminal-tree.ts";
import {
  useSidebarProjectExpandState,
  type WorkspaceSelection,
} from "./use-sidebar-workspace.ts";

const STORAGE_KEY = "orca-board.expanded-projects";
const P1 = "local:m1:1111111111111111" as const;
const P2 = "local:m1:2222222222222222" as const;
const P3 = "local:m1:3333333333333333" as const;
const A1 = AgentIdSchema.parse("m1:a1");
const A2 = AgentIdSchema.parse("m1:a2");
const A3 = AgentIdSchema.parse("m1:a3");

interface MiniAgentOption {
  readonly id: string;
  readonly status?: AgentStatus;
  readonly pinnedAt?: string;
}

interface SimulatedWorkspaceInput {
  readonly hasSnapshot: boolean;
  readonly projects: readonly ProjectGroup[];
}

function buildGroup(
  id: ProjectId,
  name: string,
  agents: readonly MiniAgentOption[],
): ProjectGroup {
  return ProjectGroupSchema.parse({
    kind: "local",
    id,
    machineCode: "m1",
    name,
    agents: agents.map((entry) => ({
      id: entry.id,
      terminalId: entry.id,
      machineCode: "m1",
      machineLabel: null,
      projectId: id,
      name: `agent-${entry.id}`,
      provider: "claude_code",
      status: entry.status ?? "working",
      waitingKind: entry.status === "waiting" ? "approval" : null,
      statusSince: "2026-12-16T08:00:00.000Z",
      activity: "running",
      turnSeq: 1,
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      ...(entry.pinnedAt !== undefined ? { pinnedAt: entry.pinnedAt } : {}),
    })),
    terminals: [],
  });
}

function strictWrapper(props: { readonly children: ReactNode }): ReactElement {
  return <StrictMode>{props.children}</StrictMode>;
}

function useSimulatedWorkspace(input: SimulatedWorkspaceInput) {
  const [sel, setSel] = useState<{
    readonly value: WorkspaceSelection | null;
    readonly isAuto: boolean;
  }>({ value: null, isAuto: false });
  const autoOpen = useAutoOpenFirstPinned({
    isAuthenticated: true,
    hasSnapshot: input.hasSnapshot,
    projects: input.projects,
    hasSelection: sel.value !== null,
    onSelectAgent: (agent) => {
      setSel({ value: { kind: "agent", agentId: agent.id }, isAuto: true });
    },
    onSelectTerminal: (terminal) => {
      setSel({ value: { kind: "terminal", terminalId: terminal.id }, isAuto: true });
    },
  });
  const sections = useMemo(() => buildTerminalTree(input.projects), [input.projects]);
  const expand = useSidebarProjectExpandState(sections, sel.value, {
    isAutoSelection: sel.isAuto,
  });
  return {
    ...expand,
    selection: sel.value,
    selectManualAgent: (agentId: typeof A1): void => {
      autoOpen.markManualNavigation();
      setSel({ value: { kind: "agent", agentId }, isAuto: false });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalThis.localStorage.removeItem(STORAGE_KEY);
});

it("falls back silently to default expand rules on corrupt JSON or localStorage getItem/setItem errors", () => {
  const sections = buildTerminalTree([
    buildGroup(P1, "one", [{ id: A1, pinnedAt: "2026-12-16T08:01:00.000Z" }]),
    buildGroup(P2, "two", [{ id: A2 }]),
  ]);

  globalThis.localStorage.setItem(STORAGE_KEY, "{not-valid-json");
  const dirtyMount = renderHook(() => useSidebarProjectExpandState(sections, null));
  expect([...dirtyMount.result.current.expandedProjectIds]).toEqual([P1]);
  dirtyMount.unmount();

  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ [P1]: "oops" }));
  const schemaMismatchMount = renderHook(() => useSidebarProjectExpandState(sections, null));
  expect([...schemaMismatchMount.result.current.expandedProjectIds]).toEqual([P1]);
  schemaMismatchMount.unmount();

  const readFn = vi.fn(() => {
    throw new DOMException("blocked read", "SecurityError");
  });
  const writeFn = vi.fn(() => {
    throw new DOMException("quota full", "QuotaExceededError");
  });
  vi.stubGlobal("localStorage", {
    getItem: readFn,
    setItem: writeFn,
    removeItem: vi.fn(),
    clear: vi.fn(),
    key: () => null,
    length: 0,
  });

  const throwingMount = renderHook(() =>
    useSidebarProjectExpandState(sections, { kind: "agent", agentId: A2 }),
  );
  expect(readFn).toHaveBeenCalledWith(STORAGE_KEY);
  expect([...throwingMount.result.current.expandedProjectIds]).toEqual([P1, P2]);
  expect(writeFn).not.toHaveBeenCalled();

  act(() => {
    throwingMount.result.current.toggleProject(P1);
  });
  expect([...throwingMount.result.current.expandedProjectIds]).toEqual([P2]);
  expect(writeFn).toHaveBeenCalledTimes(1);
});

it("keeps manually collapsed earliest-pinned project collapsed across refresh without overwriting localStorage to true", () => {
  const pinnedProjects = [
    buildGroup(P1, "earliest-pinned", [{ id: A1, pinnedAt: "2026-12-16T08:01:00.000Z" }]),
    buildGroup(P2, "second-pinned", [{ id: A2, pinnedAt: "2026-12-16T08:05:00.000Z" }]),
    buildGroup(P3, "unpinned", [{ id: A3 }]),
  ];
  const emptyInput: SimulatedWorkspaceInput = { hasSnapshot: false, projects: [] };
  const backing = new Map<string, string>();
  const setItemFn = vi.fn((key: string, val: string) => {
    backing.set(key, val);
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: setItemFn,
    removeItem: (key: string) => {
      backing.delete(key);
    },
    clear: () => {
      backing.clear();
    },
    key: () => null,
    length: 0,
  });

  const firstSession = renderHook(
    (props: SimulatedWorkspaceInput) => useSimulatedWorkspace(props),
    { initialProps: emptyInput, wrapper: strictWrapper },
  );
  firstSession.rerender({ hasSnapshot: true, projects: pinnedProjects });
  expect(firstSession.result.current.selection).toEqual({ kind: "agent", agentId: A1 });
  expect([...firstSession.result.current.expandedProjectIds]).toEqual([P1, P2]);

  act(() => {
    firstSession.result.current.toggleProject(P1);
  });
  expect([...firstSession.result.current.expandedProjectIds]).toEqual([P2]);
  expect(backing.get(STORAGE_KEY)).toBe(JSON.stringify({ [P1]: false }));
  firstSession.unmount();

  setItemFn.mockClear();
  const refreshedSession = renderHook(
    (props: SimulatedWorkspaceInput) => useSimulatedWorkspace(props),
    { initialProps: emptyInput, wrapper: strictWrapper },
  );
  refreshedSession.rerender({ hasSnapshot: true, projects: pinnedProjects });

  expect(refreshedSession.result.current.selection).toEqual({ kind: "agent", agentId: A1 });
  expect([...refreshedSession.result.current.expandedProjectIds]).toEqual([P2]);
  expect(backing.get(STORAGE_KEY)).toBe(JSON.stringify({ [P1]: false }));
  expect(setItemFn).not.toHaveBeenCalled();

  act(() => {
    refreshedSession.result.current.selectManualAgent(A1);
  });
  expect([...refreshedSession.result.current.expandedProjectIds]).toEqual([P1, P2]);
  expect(backing.get(STORAGE_KEY)).toBe("{}");
});

it("restores default collapse after unpinning or switching selection away, including previously collapsed projects reopened by user action", () => {
  const unpinnedAll = buildTerminalTree([
    buildGroup(P1, "one", [{ id: A1 }]),
    buildGroup(P2, "two", [{ id: A2 }]),
    buildGroup(P3, "three", [{ id: A3 }]),
  ]);

  const hook = renderHook(
    (props: {
      readonly sections: ReturnType<typeof buildTerminalTree>;
      readonly selection: WorkspaceSelection | null;
    }) => useSidebarProjectExpandState(props.sections, props.selection),
    { initialProps: { sections: unpinnedAll, selection: { kind: "agent", agentId: A1 } } },
  );
  expect([...hook.result.current.expandedProjectIds]).toEqual([P1]);

  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ [P2]: false, [P3]: false }));
  hook.unmount();

  const resumed = renderHook(
    (props: {
      readonly sections: ReturnType<typeof buildTerminalTree>;
      readonly selection: WorkspaceSelection | null;
    }) => useSidebarProjectExpandState(props.sections, props.selection),
    { initialProps: { sections: unpinnedAll, selection: { kind: "agent", agentId: A1 } } },
  );
  expect([...resumed.result.current.expandedProjectIds]).toEqual([P1]);

  resumed.rerender({ sections: unpinnedAll, selection: { kind: "agent", agentId: A2 } });
  expect([...resumed.result.current.expandedProjectIds]).toEqual([P2]);

  resumed.rerender({ sections: unpinnedAll, selection: { kind: "agent", agentId: A1 } });
  expect([...resumed.result.current.expandedProjectIds]).toEqual([P1]);

  const p3Pinned = buildTerminalTree([
    buildGroup(P1, "one", [{ id: A1 }]),
    buildGroup(P2, "two", [{ id: A2 }]),
    buildGroup(P3, "three", [{ id: A3, pinnedAt: "2026-12-16T08:10:00.000Z" }]),
  ]);
  resumed.rerender({ sections: p3Pinned, selection: { kind: "agent", agentId: A1 } });
  expect([...resumed.result.current.expandedProjectIds]).toEqual([P3, P1]);
  expect(globalThis.localStorage.getItem(STORAGE_KEY)).toBe("{}");

  resumed.rerender({ sections: unpinnedAll, selection: null });
  expect([...resumed.result.current.expandedProjectIds]).toEqual([]);
});

it("neither auto-expands collapsed projects nor auto-collapses expanded projects when AI status transitions to waiting", () => {
  const initialSections = buildTerminalTree([
    buildGroup(P1, "pinned-work", [
      { id: A1, status: "working", pinnedAt: "2026-12-16T08:01:00.000Z" },
    ]),
    buildGroup(P2, "collapsed-work", [{ id: A2, status: "working" }]),
    buildGroup(P3, "manual-open", [{ id: A3, status: "waiting" }]),
  ]);

  const hook = renderHook(
    (sections: ReturnType<typeof buildTerminalTree>) =>
      useSidebarProjectExpandState(sections, null),
    { initialProps: initialSections },
  );
  act(() => {
    hook.result.current.toggleProject(P3);
  });
  expect([...hook.result.current.expandedProjectIds]).toEqual([P1, P3]);

  const flippedSections = buildTerminalTree([
    buildGroup(P1, "pinned-work", [
      { id: A1, status: "waiting", pinnedAt: "2026-12-16T08:01:00.000Z" },
    ]),
    buildGroup(P2, "collapsed-work", [{ id: A2, status: "waiting" }]),
    buildGroup(P3, "manual-open", [{ id: A3, status: "idle" }]),
  ]);
  hook.rerender(flippedSections);
  expect([...hook.result.current.expandedProjectIds]).toEqual([P1, P3]);
});
