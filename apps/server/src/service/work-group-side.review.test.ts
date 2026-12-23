import { AiProgramEntrySchema, RoleEntrySchema, type RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrMachineView } from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { startSideTaskOp } from "./work-group-side.ts";
import { isSideTaskRole } from "./work-group-side-role.ts";
import { evaluateSpawnVendorRules } from "./work-group-spawn-vendor.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";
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

const BOX2: HerdrMachineView = { name: "box2", target: "ssh://box2", id: "box2-id", host: "box2", version: "1", state: "connected" };

function remoteExec(homeResult: ReturnType<typeof fakeHcExecResult>): (argv: readonly string[]) => ReturnType<typeof fakeHcExecResult> | undefined {
  return (argv) => (argv[0] === "printenv" ? homeResult : undefined);
}

it("resolves the default side directory from the remote HOME, never from the hub stateDir, and creates it before runTerminal", async () => {
  const { deps, runs, execs, order } = makeDeps({
    stateDir: "/hub/only/state",
    machines: [BOX2],
    exec: remoteExec(fakeHcExecResult({ stdout: "/home/agent\n" })),
  });
  const res = await startSideTaskOp(deps, { role: "researcher", purpose: "p", prompt: "x", machine: "box2" });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const dir = `/home/agent/.local/state/orca-board/side/${res.output.sideId}`;
  expect(runs[0]?.cwd).toBe(dir);
  expect(res.output.outputFile).toBe(`${dir}/report.md`);
  expect(execs).toEqual(expect.arrayContaining([["printenv", "HOME"], ["mkdir", "-p", dir], ["chmod", "0700", dir]]));
  expect(JSON.stringify(execs)).not.toContain("/hub/only/state");
  expect(order.indexOf("mkdir")).toBeGreaterThan(-1);
  expect(order.indexOf("chmod")).toBeLessThan(order.indexOf("run"));
  expect(order.indexOf("mkdir")).toBeLessThan(order.indexOf("run"));
});

it("does not start the terminal when creating the default directory fails, with a readable message", async () => {
  for (const failing of [
    fakeHcExecResult({ code: 1, stderr: "Permission denied" }),
    fakeHcExecResult({ code: null, timedOut: true }),
    fakeHcExecResult({ code: 2 }),
  ]) {
    const { deps, runs } = makeDeps({
      machines: [BOX2],
      exec: (argv) => (argv[0] === "printenv" ? fakeHcExecResult({ stdout: "/home/agent\n" }) : argv[0] === "mkdir" ? failing : undefined),
    });
    const outcome = await startSideTaskOp(deps, { role: "researcher", purpose: "p", prompt: "x", machine: "box2" }).then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : "non-error"),
    );
    expect(outcome).toMatch(/^side dir mkdir failed on "box2" \((exit code \d|timed out)\)(: Permission denied)?\. Check that machine, then retry\.$/u);
    expect(runs).toHaveLength(0);
  }
});

it("rejects an unusable remote HOME without starting the terminal", async () => {
  const { deps, runs } = makeDeps({ machines: [BOX2], exec: remoteExec(fakeHcExecResult({ stdout: "relative\n" })) });
  const outcome = await startSideTaskOp(deps, { role: "researcher", purpose: "p", prompt: "x", machine: "box2" }).then(
    () => "resolved",
    (err: unknown) => (err instanceof Error ? err.message : "non-error"),
  );
  expect(outcome).toContain("Invalid remote HOME");
  expect(runs).toHaveLength(0);
});

it("explains the read-only requirement when refusing a non-read-only layer-1 role", async () => {
  const { deps } = makeDeps();
  const res = await startSideTaskOp(deps, { role: "verifier", purpose: "p", prompt: "x" });
  expect(res).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "role" });
  expect(JSON.stringify(res)).toContain("toolPolicy=read_only");
});

it("keeps verifier counted for work-group vendor availability (evaluateSpawnVendorRules)", async () => {
  const program = (id: string, rules: Record<string, string>): ReturnType<typeof AiProgramEntrySchema.parse> =>
    AiProgramEntrySchema.parse({ id, mode: "cli", defaultMachine: "m1", adapter: `builtin:${id}`, modelVendorRules: rules });
  const role = (id: string, toolPolicy: RoleEntry["toolPolicy"], aiProgram: string, model: string, differ: string[] = []): RoleEntry =>
    RoleEntrySchema.parse({
      id, layer: 1, displayName: id, summary: id, invocation: "cli", aiProgram, model, toolPolicy,
      canSpawnChildren: false, escalateQuestionsToParent: false, mustDifferVendorFrom: differ,
    });
  const agy = program("agy", { gemini: "google" });
  const claude = program("claude_code", { claude: "anthropic" });
  const reviewer = role("reviewer", "read_only", "agy", "gemini-4-neon-high", ["builder"]);
  const builder = role("builder", "worker", "agy", "gemini-helium-high");
  const verifier = role("verifier", "verifier", "claude_code", "claude-opus-5-5");
  const core = new FakeWorkGroupCore("/tmp/work-1085-vendor");
  const params = {
    herdrClient: core.client, hcMachineName: "m1", primaryProgram: agy,
    primaryModelCheck: { ok: true, verified: false, reason: "no_model_check_command" } as const,
    mergedRoster: {
      groupId: "wg-1085-aaaaaa", projectId: "repo:abcdef0123456789", issueNumber: 1, issueQueue: [], completedIssues: [],
      leadTerminalId: "m1:t1", configVersion: "1".repeat(64), createdAt: "2026-12-19T00:00:00.000Z", worktrees: [],
      scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
      members: [{ terminalId: "m1:t2", address: "t2", role: "builder", deliveredReportSeq: 0, aiProgram: "agy", model: "gemini-helium-high" }],
    },
    terminals: [], aiPrograms: [agy, claude], role: reviewer,
    machineCtx: buildMachineLookupFromViews({
      boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m1" }, machines: [], nowIso: "2026-12-19T00:00:00.000Z",
    }),
  };
  // verifier 在可用厂商里：有两家厂商可用，同家（google）撞上要拒；若 verifier 被误排除，只剩一家会被降级放行。
  const refused = await evaluateSpawnVendorRules({ ...params, roles: [reviewer, builder, verifier] });
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  core.detach();
});
