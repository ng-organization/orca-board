// @vitest-environment happy-dom
import { OTHER_PROJECT_ID, type ProjectGroup } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  SidebarProjectFilter,
  isIssueTargetInScope,
  listRemoteRepoProjects,
  resolveEffectiveProjectId,
} from "./SidebarProjectFilter.tsx";

const ALPHA_ID = "repo:aaaaaaaaaaaaaaaa" as const;
const BETA_ID = "repo:bbbbbbbbbbbbbbbb" as const;
const LOCAL_ID = "local:m1:cccccccccccccccc" as const;

const SAMPLE_PROJECTS: readonly ProjectGroup[] = [
  { kind: "local", id: LOCAL_ID, machineCode: "m1", name: "local-only", agents: [], terminals: [] },
  { kind: "remote_repo", id: BETA_ID, machineCode: null, name: "beta-repo", agents: [], terminals: [] },
  { kind: "other", id: OTHER_PROJECT_ID, machineCode: null, name: "Other", agents: [], terminals: [] },
  { kind: "remote_repo", id: ALPHA_ID, machineCode: null, name: "alpha-repo", agents: [], terminals: [] },
];

afterEach(() => {
  cleanup();
});

it("lists only remote_repo projects sorted by name", () => {
  expect(listRemoteRepoProjects(SAMPLE_PROJECTS)).toEqual([
    { id: ALPHA_ID, name: "alpha-repo" },
    { id: BETA_ID, name: "beta-repo" },
  ]);
});

it("resolves effective project id and validates issue target scope", () => {
  expect(resolveEffectiveProjectId(SAMPLE_PROJECTS, null)).toBeNull();
  expect(resolveEffectiveProjectId(SAMPLE_PROJECTS, BETA_ID)).toBe(BETA_ID);
  expect(resolveEffectiveProjectId(SAMPLE_PROJECTS, LOCAL_ID)).toBeNull();
  expect(resolveEffectiveProjectId(SAMPLE_PROJECTS, OTHER_PROJECT_ID)).toBeNull();
  expect(
    resolveEffectiveProjectId(
      SAMPLE_PROJECTS.filter((project) => project.id !== BETA_ID),
      BETA_ID,
    ),
  ).toBeNull();
  expect(isIssueTargetInScope(SAMPLE_PROJECTS, null, { projectId: ALPHA_ID, number: 1 })).toBe(true);
  expect(isIssueTargetInScope(SAMPLE_PROJECTS, BETA_ID, { projectId: ALPHA_ID, number: 1 })).toBe(false);
  expect(isIssueTargetInScope(SAMPLE_PROJECTS, null, { projectId: LOCAL_ID, number: 1 })).toBe(false);
});

it("notifies selected project id and falls back to all when selection disappears", async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  const { rerender } = render(
    <SidebarProjectFilter
      locale="zh-CN"
      projects={SAMPLE_PROJECTS}
      selectedProjectId={null}
      onSelectProjectId={onSelect}
    />,
  );
  const select = screen.getByTestId("sidebar-project-filter");
  await user.selectOptions(select, BETA_ID);
  expect(onSelect).toHaveBeenCalledWith(BETA_ID);

  rerender(
    <SidebarProjectFilter
      locale="zh-CN"
      projects={SAMPLE_PROJECTS.filter((p) => p.id !== BETA_ID)}
      selectedProjectId={BETA_ID}
      onSelectProjectId={onSelect}
    />,
  );
  expect(select instanceof HTMLSelectElement ? select.value : null).toBe("");
});
