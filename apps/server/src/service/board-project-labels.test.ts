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

const NONE_IN_USE = (): boolean => false;

it("matches a name only when exactly one project that fits the machine has it", () => {
  const known = new KnownProjects();
  const label = { kind: "name", name: "alpha-repo" } as const;
  expect(known.match(label, "m1", NONE_IN_USE)).toEqual({ kind: "unresolved" });
  known.remember(localProject("m2", "alpha-repo"));
  expect(known.match(label, "m1", NONE_IN_USE), "only on another machine").toEqual({ kind: "none" });
  known.remember(ALPHA);
  expect(known.match(label, "m1", NONE_IN_USE), "the other machine's project is no candidate").toEqual({ kind: "matched", project: ALPHA });
  expect(known.match(label, "m2", NONE_IN_USE)).toEqual({ kind: "unresolved" });
  known.remember(remoteProject("alpha-repo", "other-org"));
  expect(known.match(label, "m1", NONE_IN_USE)).toEqual({ kind: "unresolved" });
});

it("never offers the catch-all groups as a labelled project", () => {
  const known = new KnownProjects();
  known.remember(OTHER_PROJECT_SUMMARY);
  known.remember(RESOLVING_PROJECT_SUMMARY);
  expect(known.match({ kind: "name", name: OTHER_PROJECT_SUMMARY.name }, "m1", NONE_IN_USE)).toEqual({ kind: "unresolved" });
});

it("follows configured remote aliases for an old project id", () => {
  const [oldId, newId] = [GAMMA.id, ALPHA.id].map((id) => RemoteRepoProjectIdSchema.parse(id));
  if (oldId === undefined || newId === undefined) throw new Error("ids missing");
  const known = new KnownProjects(new Map([[oldId, { id: newId, name: ALPHA.name }]]));
  known.remember(ALPHA);
  expect(known.match({ kind: "id", id: oldId }, "m1", NONE_IN_USE)).toEqual({ kind: "matched", project: ALPHA });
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

const BY_NAME = { kind: "name", name: "alpha-repo" } as const;
const ids = (...raw: readonly string[]) => raw.map((id) => TerminalIdSchema.parse(id));

it("keeps matching and showing one name when clones of a project spell it differently", () => {
  const [lead, lower, upper] = ids("m1:t1", "m1:t2", "m1:t3");
  if (lead === undefined || lower === undefined || upper === undefined) throw new Error("ids missing");
  const lineage = new ProjectLineageTracker();
  lineage.set(lead, OTHER_PROJECT_SUMMARY, null, null, BY_NAME);
  for (let round = 0; round < 2; round += 1) {
    lineage.set(lower, ALPHA, null);
    expect([lead, lower].map((id) => lineage.resolve(id))).toEqual([ALPHA, ALPHA]);
    lineage.set(upper, { ...ALPHA, name: "Alpha-Repo" }, null);
    expect([lead, lower, upper].map((id) => lineage.resolve(id))).toEqual([ALPHA, ALPHA, ALPHA]);
  }
});

it("among same-named projects picks the only one a live terminal's folder is in", () => {
  const [lead, inAlpha, inTwin] = ids("m1:t1", "m1:t2", "m1:t3");
  if (lead === undefined || inAlpha === undefined || inTwin === undefined) throw new Error("ids missing");
  const twin = localProject("m1", "alpha-repo");
  const lineage = new ProjectLineageTracker();
  lineage.set(lead, OTHER_PROJECT_SUMMARY, null, null, BY_NAME);
  lineage.set(inAlpha, ALPHA, null);
  lineage.set(inTwin, twin, null);
  expect(lineage.resolve(lead), "both in use").toEqual(RESOLVING_PROJECT_SUMMARY);
  lineage.set(inTwin, twin, null, null, null, false);
  expect(lineage.resolve(lead), "a crashed terminal does not use its folder").toEqual(ALPHA);
  lineage.set(inTwin, twin, null);
  lineage.delete(inTwin);
  expect(lineage.resolve(lead), "closed").toEqual(ALPHA);
  lineage.delete(inAlpha);
  expect(lineage.resolve(lead), "neither in use; the label itself does not count").toEqual(RESOLVING_PROJECT_SUMMARY);
});

it("follows a local repository that gains an origin and so a new project id", () => {
  const [lead, worker] = ids("m1:t1", "m1:t2");
  if (lead === undefined || worker === undefined) throw new Error("ids missing");
  const before = localProject("m1", "alpha-repo");
  const lineage = new ProjectLineageTracker();
  lineage.set(lead, OTHER_PROJECT_SUMMARY, null, null, BY_NAME);
  lineage.set(worker, before, null);
  expect(lineage.resolve(lead)).toEqual(before);
  lineage.set(worker, ALPHA, null);
  expect(lineage.resolve(lead)).toEqual(ALPHA);
});

it("matches a remote project's name in any case, a local one's only as spelled", () => {
  const known = new KnownProjects();
  known.remember({ ...ALPHA, name: "Alpha-Repo" });
  known.remember(localProject("m1", "Solo"));
  expect(known.match(BY_NAME, "m1", NONE_IN_USE)).toEqual({ kind: "matched", project: { ...ALPHA, name: "Alpha-Repo" } });
  expect(known.match({ kind: "name", name: "solo" }, "m1", NONE_IN_USE)).toEqual({ kind: "unresolved" });
});
