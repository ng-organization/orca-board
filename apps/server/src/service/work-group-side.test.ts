import { LOCAL_MACHINE_CODE, type AiProgramEntry, type RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { startSideTaskOp } from "./work-group-side.ts";
import { LIAISON_ROLE, PROJECT_ID, ROLES, SIDE_REVIEWER_ROLE, makeDeps } from "./work-group-side-test-fixture.ts";

it("degrades to same vendor with warning when only one vendor is available and explicit authorVendor matches", async () => {
  const singleVendorPrograms: readonly AiProgramEntry[] = [
    {
      id: "agy",
      mode: "cli",
      defaultMachine: "m1",
      adapter: "builtin:agy",
      statusReporting: "osc7501",
      modelCheckCommand: ["agy", "models"],
      modelVendorRules: { gemini: "google" },
    },
  ];
  const singleRoles: readonly RoleEntry[] = [
    { ...LIAISON_ROLE, aiProgram: "agy", model: "gemini-helium-high" },
    { ...SIDE_REVIEWER_ROLE, aiProgram: "agy", model: "gemini-4-neon-high" },
  ];
  const { deps, runs, writes } = makeDeps({
    roles: singleRoles,
    programs: singleVendorPrograms,
    modelsStdout: "gemini-4-neon-high\ngemini-helium-high\n",
  });

  const res = await startSideTaskOp(deps, {
    role: "side_reviewer",
    purpose: "Single vendor blind review",
    prompt: "Check draft",
    authorVendor: "google",
    marker: "CUSTOM-DONE",
  });

  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.output.degradedToSameVendor).toBe(true);
  expect(res.output.warning).toContain("google");
  expect(res.output.marker).toBe("CUSTOM-DONE");
  expect(res.output.labels["orca.vendor.degraded"]).toBe("true");
  expect(runs).toHaveLength(1);
  expect(writes.some((w) => w.path.endsWith("/role-settings.json"))).toBe(true);
  expect(writes.some((w) => w.path.endsWith("/task-prompt.md") && w.content.includes("CUSTOM-DONE"))).toBe(true);
});

it("rejects explicit authorVendor conflict when multiple vendors are available", async () => {
  const { deps, runs } = makeDeps();
  const res = await startSideTaskOp(deps, {
    role: "researcher",
    purpose: "Check authorVendor conflict",
    prompt: "Review",
    authorVendor: "anthropic",
  });
  expect({
    ok: res.ok,
    code: res.ok ? null : res.code,
    hasVendor: !res.ok && res.code === "INVALID_INPUT" && /vendor/iu.test(res.message ?? ""),
  }).toEqual({ ok: false, code: "INVALID_INPUT", hasVendor: true });
  expect(runs).toHaveLength(0);
});

it("rejects liaison, spawning roles, layer-2 targets, and layer-2 callers", async () => {
  const { deps } = makeDeps();
  for (const badRole of ["liaison", "dispatcher", "worker", "unknown_role"]) {
    const res = await startSideTaskOp(deps, { role: badRole, purpose: "p", prompt: "x" });
    expect({ badRole, ok: res.ok, code: res.ok ? null : res.code }).toEqual({
      badRole,
      ok: false,
      code: "INVALID_INPUT",
    });
  }

  const workerCaller = makeDeps({
    identity: {
      kind: "role",
      role: "worker",
      machineCode: LOCAL_MACHINE_CODE,
      projectId: PROJECT_ID,
      workGroupId: "m1:wg-1-abc123",
      issueNumber: 1,
    },
  });
  const denied = await startSideTaskOp(workerCaller.deps, { role: "side_reviewer", purpose: "p", prompt: "x" });
  expect(denied).toMatchObject({ ok: false, code: "FORBIDDEN" });
});

it("wraps launch command with account binding and sets orca.account label when configured", async () => {
  const boundRoles = ROLES.map((r) =>
    r.id === "side_reviewer" ? { ...r, accountAlias: "agy-helium" } : r,
  );
  const { deps, runs } = makeDeps({
    roles: boundRoles,
    accountBindings: [
      { machineId: "hub-core-id", accountAlias: "agy-helium", adapter: "agy_swap", accountRef: "1" },
    ],
  });
  const res = await startSideTaskOp(deps, {
    role: "side_reviewer",
    purpose: "Review with binding",
    prompt: "Check draft",
    outputFile: "/custom/out/report.md",
    cwd: "/custom/out",
  });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  expect(res.output.accountAlias).toBe("agy-helium");
  expect(res.output.outputFile).toBe("/custom/out/report.md");
  expect(res.output.labels["orca.account"]).toBe("agy-helium");
  expect(runs[0]?.cwd).toBe("/custom/out");
  expect(runs[0]?.argv.slice(0, 5)).toEqual(["agy-swap", "run", "1", "--no-failover", "--"]);
});

