import {
  MachineCodeSchema, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY, RemoteRepoProjectIdSchema, TerminalIdSchema,
  deriveLocalProjectId, deriveRemoteProjectId, type ProjectSummary,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { ProjectLineageTracker } from "./board-project-grouping.ts";
import { KnownProjects, parseProjectLabel } from "./board-project-labels.ts";

function remoteProject(name: string, org = "example-org"): ProjectSummary {
  const id = deriveRemoteProjectId(`https://example.com/${org}/${name}.git`);
  if (id === null) throw new Error(`no project id for ${name}`);
  return { kind: "remote_repo", id, machineCode: null, name };
}

function localProject(machine: string, name: string): ProjectSummary {
  const machineCode = MachineCodeSchema.parse(machine);
  return { kind: "local", id: deriveLocalProjectId(machineCode, `/work/${name}`), machineCode, name };
}

const ALPHA = remoteProject("alpha-repo");
const GAMMA = remoteProject("gamma-repo");

it("reads orca.project before project, and trims both", () => {
  expect(parseProjectLabel({ "orca.project": ` ${ALPHA.id} `, project: "gamma-repo" })).toEqual({ kind: "id", id: ALPHA.id });
  expect(parseProjectLabel({ project: "  alpha-repo " })).toEqual({ kind: "name", name: "alpha-repo" });
});

it.each(["", "   ", "other", "resolving", "repo:xyz", "/work/alpha-repo", "x".repeat(5_000)])(
  "treats an invalid orca.project (%#) as not written and falls back to project",
  (raw) => {
    expect(parseProjectLabel({ "orca.project": raw, project: "alpha-repo" })).toEqual({ kind: "name", name: "alpha-repo" });
    expect(parseProjectLabel({ "orca.project": raw })).toBeNull();
  },
);

it.each(["", "  ", "alpha\nrepo", "alpha\u0000repo", "alpha\u202erepo", "x".repeat(201)])(
  "treats an invalid project name (%#) as not written",
  (raw) => { expect(parseProjectLabel({ project: raw })).toBeNull(); },
);

it("matches a name only when exactly one project that fits the machine has it", () => {
  const known = new KnownProjects();
  const label = { kind: "name", name: "alpha-repo" } as const;
  expect(known.match(label, "m1")).toEqual({ kind: "unresolved" });
  known.remember(localProject("m2", "alpha-repo"));
  expect(known.match(label, "m1"), "only on another machine").toEqual({ kind: "none" });
  known.remember(ALPHA);
  expect(known.match(label, "m1"), "the other machine's project is no candidate").toEqual({ kind: "matched", project: ALPHA });
  expect(known.match(label, "m2")).toEqual({ kind: "unresolved" });
  known.remember(remoteProject("alpha-repo", "other-org"));
  expect(known.match(label, "m1")).toEqual({ kind: "unresolved" });
});

it("never offers the catch-all groups as a labelled project", () => {
  const known = new KnownProjects();
  known.remember(OTHER_PROJECT_SUMMARY);
  known.remember(RESOLVING_PROJECT_SUMMARY);
  expect(known.match({ kind: "name", name: OTHER_PROJECT_SUMMARY.name }, "m1")).toEqual({ kind: "unresolved" });
});

it("follows configured remote aliases for an old project id", () => {
  const [oldId, newId] = [GAMMA.id, ALPHA.id].map((id) => RemoteRepoProjectIdSchema.parse(id));
  if (oldId === undefined || newId === undefined) throw new Error("ids missing");
  const known = new KnownProjects(new Map([[oldId, { id: newId, name: ALPHA.name }]]));
  known.remember(ALPHA);
  expect(known.match({ kind: "id", id: oldId }, "m1")).toEqual({ kind: "matched", project: ALPHA });
});

it("puts the labelled project before own folder and group vote, and leaves unlabelled members alone", () => {
  const [t1, t2, t3] = ["m1:t1", "m1:t2", "m1:t3"].map((id) => TerminalIdSchema.parse(id));
  if (t1 === undefined || t2 === undefined || t3 === undefined) throw new Error("ids missing");
  const lineage = new ProjectLineageTracker();
  lineage.rememberProject(ALPHA);
  lineage.set(t1, GAMMA, null, "g1", { kind: "name", name: "alpha-repo" });
  lineage.set(t2, OTHER_PROJECT_SUMMARY, t1, "g1");
  expect(lineage.resolve(t1)).toEqual(ALPHA);
  expect(lineage.resolve(t2), "the vote still counts folders only").toEqual(GAMMA);
  lineage.set(t3, OTHER_PROJECT_SUMMARY, null, null, { kind: "name", name: "unknown-repo" });
  expect(lineage.resolve(t3)).toEqual(RESOLVING_PROJECT_SUMMARY);
  lineage.delete(t3);
  lineage.set(t3, OTHER_PROJECT_SUMMARY, null);
  expect(lineage.resolve(t3), "a deleted terminal's label is forgotten").toEqual(OTHER_PROJECT_SUMMARY);
});
