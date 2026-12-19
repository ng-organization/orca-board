import {
  MachineCodeSchema,
  OTHER_PROJECT_SUMMARY,
  TerminalIdSchema,
  deriveLocalProjectId,
  deriveRemoteProjectId,
  isOrcaWorkGroupLabel,
  type ProjectSummary,
  type TerminalId,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { ProjectLineageTracker } from "./board-project-grouping.ts";

function makeRemoteProject(name: string, origin: string): ProjectSummary {
  const id = deriveRemoteProjectId(origin);
  if (id === null) throw new Error(`invalid origin ${origin}`);
  return { kind: "remote_repo", id, machineCode: null, name };
}

const REPO_C = makeRemoteProject("gamma-repo", "https://example.com/example-org/gamma-repo.git");
const REPO_A = makeRemoteProject("alpha-repo", "https://example.com/example-org/alpha-repo.git");
const REPO_D = makeRemoteProject("depot-repo", "https://example.com/example-org/depot-repo.git");

function tid(raw: string): TerminalId {
  return TerminalIdSchema.parse(raw);
}

it("picks majority repo project and breaks ties by ascending project id", () => {
  expect(REPO_C.id < REPO_A.id && REPO_A.id < REPO_D.id).toBe(true);
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), REPO_D, null, null);
  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g1");
  lineage.set(tid("m1:t3"), REPO_A, tid("m1:t2"), "g1");
  lineage.set(tid("m1:t4"), REPO_C, tid("m1:t2"), "g1");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_C);
  expect(lineage.resolve(tid("m1:t3"))).toEqual(REPO_C);
  expect(lineage.resolve(tid("m1:t4"))).toEqual(REPO_C);

  lineage.set(tid("m1:t5"), REPO_A, tid("m1:t2"), "g1");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m1:t4"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_D);
});

it("retains last resolved group project until every member disappears, then forgets", () => {
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), REPO_D, null, null);
  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g4");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_D);

  lineage.set(tid("m1:t3"), REPO_A, tid("m1:t2"), "g4");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_A);

  lineage.delete(tid("m1:t3"));
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_A);

  lineage.delete(tid("m1:t2"));
  lineage.set(tid("m1:t4"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g4");
  expect(lineage.resolve(tid("m1:t4"))).toEqual(REPO_D);
});

it("forgets old group when last member drops its group label", () => {
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), REPO_D, null, null);
  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g1");
  lineage.set(tid("m1:t3"), REPO_A, tid("m1:t2"), "g1");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_A);

  lineage.delete(tid("m1:t3"));
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_A);

  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), null);
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_D);

  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g1");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(REPO_D);
});

it("stops parent traversal at the first group-member ancestor even when that ancestor is outside any repo", () => {
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), REPO_D, null, null);
  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "g1");
  lineage.set(tid("m1:t3"), REPO_A, tid("m1:t2"), "g1");
  lineage.set(tid("m1:t6"), OTHER_PROJECT_SUMMARY, tid("m1:t2"), null);
  expect(lineage.resolve(tid("m1:t6"))).toEqual(REPO_A);

  lineage.delete(tid("m1:t3"));
  expect(lineage.resolve(tid("m1:t6"))).toEqual(REPO_A);
});

it("isolates groups by machineCode and cleans up machine groups on deleteForMachine", () => {
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), REPO_A, null, "g1");
  lineage.set(tid("m2:t1"), REPO_C, null, "g1");
  lineage.set(tid("m2:t2"), OTHER_PROJECT_SUMMARY, tid("m2:t1"), "g1");
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m2:t1"))).toEqual(REPO_C);
  expect(lineage.resolve(tid("m2:t2"))).toEqual(REPO_C);

  lineage.deleteForMachine(MachineCodeSchema.parse("m2"));
  lineage.set(tid("m2:t3"), OTHER_PROJECT_SUMMARY, null, "g1");
  expect(lineage.resolve(tid("m2:t3"))).toEqual(OTHER_PROJECT_SUMMARY);
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);
});

it("merges valid orca work group labels across machines using remote_repo only and retains until all members leave", () => {
  expect(isOrcaWorkGroupLabel("wg-746-abc123")).toBe(true);
  expect(isOrcaWorkGroupLabel("wg-746-abc12")).toBe(false);
  expect(isOrcaWorkGroupLabel("wg-746-ABC123")).toBe(false);
  expect(isOrcaWorkGroupLabel("side")).toBe(false);

  const m2 = MachineCodeSchema.parse("m2");
  const localM2: ProjectSummary = {
    kind: "local",
    id: deriveLocalProjectId(m2, "/work/local"),
    machineCode: m2,
    name: "local",
  };
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), OTHER_PROJECT_SUMMARY, null, "wg-746-abc123");
  lineage.set(tid("m2:t1"), localM2, null, "wg-746-abc123");
  lineage.set(tid("m2:t2"), REPO_A, null, "wg-746-abc123");

  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m2:t1"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m2:t2"))).toEqual(REPO_A);

  lineage.deleteForMachine(m2);
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);

  lineage.delete(tid("m1:t1"));
  lineage.set(tid("m1:t2"), OTHER_PROJECT_SUMMARY, null, "wg-746-abc123");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(OTHER_PROJECT_SUMMARY);
});

it("falls back to local repo for single-machine orca work group while keeping other machines compatible", () => {
  const m1 = MachineCodeSchema.parse("m1");
  const localM1: ProjectSummary = {
    kind: "local",
    id: deriveLocalProjectId(m1, "/work/local-only"),
    machineCode: m1,
    name: "local-only",
  };
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), OTHER_PROJECT_SUMMARY, null, "wg-746-xyz789");
  lineage.set(tid("m1:t2"), localM1, tid("m1:t1"), "wg-746-xyz789");
  lineage.set(tid("m2:t4"), OTHER_PROJECT_SUMMARY, tid("m1:t1"), "wg-746-xyz789");

  expect(lineage.resolve(tid("m1:t1"))).toEqual(localM1);
  expect(lineage.resolve(tid("m1:t2"))).toEqual(localM1);
  expect(lineage.resolve(tid("m2:t4"))).toEqual(OTHER_PROJECT_SUMMARY);
});

it("retains recognized remote_repo for an orca work group even when a local-repo member remains and the remote_repo member temporarily leaves", () => {
  const m1 = MachineCodeSchema.parse("m1");
  const localM1: ProjectSummary = {
    kind: "local",
    id: deriveLocalProjectId(m1, "/work/local-only"),
    machineCode: m1,
    name: "local-only",
  };
  const lineage = new ProjectLineageTracker();
  lineage.set(tid("m1:t1"), localM1, null, "wg-746-ret001");
  lineage.set(tid("m2:t4"), REPO_A, null, "wg-746-ret001");
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m2:t4"))).toEqual(REPO_A);

  lineage.set(tid("m2:t4"), OTHER_PROJECT_SUMMARY, null, "wg-746-ret001");
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);
  expect(lineage.resolve(tid("m2:t4"))).toEqual(REPO_A);

  // Also stays on REPO_A when the remote_repo member exits while local member stays
  lineage.delete(tid("m2:t4"));
  expect(lineage.resolve(tid("m1:t1"))).toEqual(REPO_A);

  // Only resets after every member leaves the group
  lineage.delete(tid("m1:t1"));
  lineage.set(tid("m1:t2"), localM1, null, "wg-746-ret001");
  expect(lineage.resolve(tid("m1:t2"))).toEqual(localM1);
});
