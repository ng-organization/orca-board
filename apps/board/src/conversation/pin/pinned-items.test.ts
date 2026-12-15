// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  PlainTerminalSummarySchema,
  ProjectGroupSchema,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectGroup,
} from "@orca-board/contract";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { collectPinnedItems, useAutoOpenFirstPinned } from "./pinned-items.ts";

const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";

afterEach(() => {
  cleanup();
});

function makeProject(params: {
  readonly agents?: readonly { readonly id: string; readonly pinnedAt?: string }[];
  readonly terminals?: readonly { readonly id: string; readonly pinnedAt?: string }[];
}): ProjectGroup {
  return ProjectGroupSchema.parse({
    kind: "local",
    id: PROJECT_ID,
    machineCode: "m1",
    name: "alpha",
    agents: (params.agents ?? []).map((a) =>
      AgentSummarySchema.parse({
        id: a.id,
        terminalId: a.id,
        machineCode: "m1",
        machineLabel: null,
        projectId: PROJECT_ID,
        name: `ai-${a.id}`,
        provider: "claude_code",
        status: "idle",
        waitingKind: null,
        statusSince: "2026-12-10T10:00:00.000Z",
        activity: null,
        turnSeq: 1,
        parentTerminalId: null,
        roleLabel: null,
        groupLabel: null,
        ...(a.pinnedAt !== undefined ? { pinnedAt: a.pinnedAt } : {}),
      }),
    ),
    terminals: (params.terminals ?? []).map((term) =>
      PlainTerminalSummarySchema.parse({
        id: term.id,
        machineCode: "m1",
        machineLabel: null,
        projectId: PROJECT_ID,
        name: `sh-${term.id}`,
        command: "bash",
        title: null,
        startedAt: "2026-12-10T09:50:00.000Z",
        parentTerminalId: null,
        roleLabel: null,
        groupLabel: null,
        ...(term.pinnedAt !== undefined ? { pinnedAt: term.pinnedAt } : {}),
      }),
    ),
  });
}

it("sorts pinned AI and plain terminals from earliest to latest pinnedAt and breaks ties by id", () => {
  const project = makeProject({
    agents: [
      { id: "m1:t4", pinnedAt: "2026-12-10T10:02:00.000Z" },
      { id: "m1:t1" },
      { id: "m1:t2", pinnedAt: "2026-12-10T10:01:00.000Z" },
    ],
    terminals: [
      { id: "m1:t3", pinnedAt: "2026-12-10T10:02:00.000Z" },
      { id: "m1:t9" },
    ],
  });

  const pinned = collectPinnedItems([project]);
  expect(pinned.map((item) => ({ kind: item.kind, id: item.terminalId }))).toEqual([
    { kind: "agent", id: "m1:t2" },
    { kind: "terminal", id: "m1:t3" },
    { kind: "agent", id: "m1:t4" },
  ]);
});

it("breaks ties directly by terminalId when equivalent ISO timestamps have different offsets", () => {
  const project = makeProject({
    agents: [
      { id: "m1:t2", pinnedAt: "2026-12-10T12:02:00.000+02:00" },
      { id: "m1:t1", pinnedAt: "2026-12-10T10:02:00.000Z" },
    ],
    terminals: [
      { id: "m1:t0", pinnedAt: "2026-12-10T19:02:00.000+09:00" },
    ],
  });

  const pinned = collectPinnedItems([project]);
  expect(pinned.map((item) => item.terminalId)).toEqual(["m1:t0", "m1:t1", "m1:t2"]);
});

it("returns empty array when no terminals carry pinnedAt", () => {
  const project = makeProject({
    agents: [{ id: "m1:t1" }],
    terminals: [{ id: "m1:t2" }],
  });
  expect(collectPinnedItems([project])).toEqual([]);
});

it("uses latest render callbacks on snapshot arrival and re-triggers auto-open after logout and re-login", () => {
  const staleSelectAgent = vi.fn<(agent: AgentSummary) => void>();
  const freshSelectAgent = vi.fn<(agent: AgentSummary) => void>();
  const selectTerminal = vi.fn<(terminal: PlainTerminalSummary) => void>();
  const firstProject = makeProject({
    agents: [{ id: "m1:t1", pinnedAt: "2026-12-10T10:01:00.000Z" }],
  });
  const reloginProject = makeProject({
    terminals: [{ id: "m1:t9", pinnedAt: "2026-12-10T10:05:00.000Z" }],
  });

  const initialProps: Parameters<typeof useAutoOpenFirstPinned>[0] = {
    isAuthenticated: true,
    hasSnapshot: false,
    projects: [],
    hasSelection: false,
    onSelectAgent: staleSelectAgent,
    onSelectTerminal: selectTerminal,
  };

  const { rerender } = renderHook(
    (hookProps: Parameters<typeof useAutoOpenFirstPinned>[0]) =>
      useAutoOpenFirstPinned(hookProps),
    { initialProps },
  );

  rerender({
    isAuthenticated: true,
    hasSnapshot: true,
    projects: [firstProject],
    hasSelection: false,
    onSelectAgent: freshSelectAgent,
    onSelectTerminal: selectTerminal,
  });

  expect(staleSelectAgent).not.toHaveBeenCalled();
  expect(freshSelectAgent).toHaveBeenCalledTimes(1);
  expect(freshSelectAgent.mock.calls[0]?.[0].id).toBe("m1:t1");

  rerender({
    isAuthenticated: false,
    hasSnapshot: false,
    projects: [],
    hasSelection: false,
    onSelectAgent: freshSelectAgent,
    onSelectTerminal: selectTerminal,
  });

  rerender({
    isAuthenticated: true,
    hasSnapshot: true,
    projects: [reloginProject],
    hasSelection: false,
    onSelectAgent: freshSelectAgent,
    onSelectTerminal: selectTerminal,
  });

  expect(selectTerminal).toHaveBeenCalledTimes(1);
  expect(selectTerminal.mock.calls[0]?.[0].id).toBe("m1:t9");
});
