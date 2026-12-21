import { expect, it } from "vitest";
import type { RoleEntry } from "@orca-board/contract";
import { startSideTaskOp } from "./work-group-side.ts";
import { isSideTaskRole } from "./work-group-side-role.ts";
import { LIAISON_ROLE, ROLES, makeDeps } from "./work-group-side-test-fixture.ts";

it("rejects the work-group verifier role as a side task role", async () => {
  const { deps, runs } = makeDeps();
  const res = await startSideTaskOp(deps, { role: "verifier", purpose: "p", prompt: "x" });
  expect({ ok: res.ok, code: res.ok ? null : res.code }).toEqual({ ok: false, code: "INVALID_INPUT" });
  expect(runs).toHaveLength(0);
});

it("keeps side roles but not verifier out of work-group vendor availability", () => {
  const byId = (id: string): RoleEntry => ROLES.find((r) => r.id === id) ?? LIAISON_ROLE;
  expect(isSideTaskRole(byId("verifier"))).toBe(false);
  expect(isSideTaskRole(byId("researcher"))).toBe(true);
  expect(isSideTaskRole(byId("side_reviewer"))).toBe(true);
});

it("fails closed when explicit authorRole is not in the role table", async () => {
  const { deps, runs } = makeDeps();
  const res = await startSideTaskOp(deps, { role: "side_reviewer", purpose: "p", prompt: "x", authorRole: "ghost" });
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "authorRole" });
  expect(runs).toHaveLength(0);
});

it("creates the default isolated directory on the target machine before launching", async () => {
  const { deps, runs, execs } = makeDeps({ stateDir: "/var/orca-state" });
  const res = await startSideTaskOp(deps, { role: "researcher", purpose: "p", prompt: "x" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const dir = runs[0]?.cwd ?? "";
  expect(dir).toBe(`/var/orca-state/side/${res.output.sideId}`);
  expect(execs).toEqual(expect.arrayContaining([["mkdir", "-p", dir], ["chmod", "0700", dir]]));
});

it("does not create a directory when both outputFile and cwd are explicit", async () => {
  const { deps, execs } = makeDeps();
  const res = await startSideTaskOp(deps, { role: "researcher", purpose: "p", prompt: "x", outputFile: "/o/r.md", cwd: "/o" });
  expect(res.ok).toBe(true);
  expect(execs.filter((argv) => argv[0] === "mkdir")).toEqual([]);
});
