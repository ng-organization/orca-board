import { AiProgramEntrySchema, RoleEntrySchema, type AiProgramEntry, type RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../../testing/work-groups-805-core-test-fixture.ts";
import { collectUsableVendors } from "./spawn-candidate-vendors.ts";

function program(id: string, mode: AiProgramEntry["mode"], vendorRules: Record<string, string>, listed = false): AiProgramEntry {
  return AiProgramEntrySchema.parse({
    id, mode, defaultMachine: "m1", adapter: `builtin:${id}`, modelVendorRules: vendorRules, ...(listed ? { modelCheckCommand: [id, "models"] } : {}),
  });
}

function role(id: string, extra: Partial<RoleEntry>): RoleEntry {
  return RoleEntrySchema.parse({
    id, layer: 2, displayName: id, summary: id, invocation: "cli", aiProgram: "agy", model: "gemini-4-neon-high", toolPolicy: "read_only", ...extra,
  });
}

const AGY = program("agy", "cli", { gemini: "google", claude: "anthropic" }, true);
const CLAUDE = program("claude_code", "cli", { claude: "anthropic" });
const APP = program("gemini_app", "gemini_app", { gemini: "google" });

/** `installed` maps a device to the models `agy models` lists there; a device left out has no agy. */
async function usable(params: {
  readonly installed: Readonly<Record<string, string>>; readonly machines: readonly string[]; readonly programs: readonly AiProgramEntry[];
  readonly roles: readonly RoleEntry[]; readonly appWorks?: boolean; readonly missing?: readonly string[];
  readonly listing?: () => Promise<HerdrExecResult>;
}) {
  const appChecks: string[] = [];
  const core = new FakeWorkGroupCore("/tmp/work-1366-vendors");
  const result = await collectUsableVendors({
    deps: {
      herdrClient: {
        ...core.client,
        execOnMachine: ({ machineName }) => {
          if (params.listing !== undefined) return params.listing();
          const models = params.installed[machineName];
          return Promise.resolve(fakeHcExecResult(models === undefined ? { code: 127, stderr: "agy: command not found" } : { stdout: models }));
        },
      },
      geminiPreflight: {
        check: ({ machine }) => {
          appChecks.push(machine);
          return Promise.resolve({ ok: params.appWorks === true, machine, checks: [], missingDependencies: [], needsInstallConsent: false });
        },
        answerInstallConsent: () => Promise.reject(new Error("must not install anything")),
      },
    },
    machineNames: params.machines, roles: params.roles, aiPrograms: params.programs,
    isProgramMissing: (...[, looked]) => Promise.resolve(params.missing?.includes(looked.id) === true),
  });
  core.detach();
  return { vendors: result.ok ? [...result.vendors].sort() : result, appChecks };
}

it("joins the vendors of all target devices and leaves out programs that are not installed", async () => {
  const base = { installed: { m1: "gemini-4-neon-high\n", box2: "claude-sonnet-5-5\n" }, programs: [AGY], roles: [role("reviewer", {})] };
  expect((await usable({ ...base, machines: ["m1"] })).vendors).toEqual(["google"]);
  expect((await usable({ ...base, machines: ["m1", "box2"] })).vendors).toEqual(["anthropic", "google"]);
  expect((await usable({ ...base, machines: ["box3"] })).vendors).toEqual([]);
});

it("counts a program that only a fallback uses, but not one that only a side role uses", async () => {
  const claudeFallback = { id: "claude", order: 1, aiProgram: "claude_code", model: "claude-opus-5-5" };
  const base = { installed: { m1: "gemini-4-neon-high\n" }, machines: ["m1"], programs: [AGY, CLAUDE] };
  expect((await usable({ ...base, roles: [role("reviewer", { fallbacks: [claudeFallback] })] })).vendors).toEqual(["anthropic", "google"]);
  const missing = await usable({ ...base, missing: ["claude_code"], roles: [role("reviewer", { fallbacks: [claudeFallback] })] });
  expect(missing.vendors, "looked up and found absent").toEqual(["google"]);
  const side = role("researcher", { layer: 1, aiProgram: "claude_code", model: "claude-opus-5-5" });
  expect((await usable({ ...base, roles: [role("reviewer", {}), side] })).vendors).toEqual(["google"]);
});

it("counts the Gemini app only where it works, and checks it only while the answer is open", async () => {
  const app = { id: "app", order: 1, invocation: "gemini_app" as const, aiProgram: "gemini_app", model: "gemini-app-carbon" };
  const base = { machines: ["m1"], programs: [AGY, APP], roles: [role("reviewer", { fallbacks: [app] })] };
  const onlyClaude = { ...base, installed: { m1: "claude-sonnet-5-5\n" } };
  expect(await usable({ ...onlyClaude, appWorks: false })).toEqual({ vendors: ["anthropic"], appChecks: ["m1"] });
  expect(await usable({ ...onlyClaude, appWorks: true })).toEqual({ vendors: ["anthropic", "google"], appChecks: ["m1"] });
  expect(await usable({ ...base, installed: { m1: "gemini-4-neon-high\n" }, appWorks: true })).toEqual({ vendors: ["google"], appChecks: [] });
});

it("refuses when a model list fails, without repeating what the command printed", async () => {
  const printed = "login expired for someone@example.com at /home/someone/.secret-dir";
  const base = { installed: {}, machines: ["m1"], programs: [AGY], roles: [role("reviewer", {})] };
  const exited = await usable({ ...base, listing: () => Promise.resolve(fakeHcExecResult({ code: 3, stderr: printed })) });
  const threw = await usable({ ...base, listing: () => Promise.reject(new Error(printed)) });
  expect([exited.vendors, threw.vendors]).toMatchObject([{ ok: false }, { ok: false }]);
  expect(JSON.stringify(exited)).toContain("(model_check_failed, exit code 3)");
  expect(JSON.stringify(threw)).toContain("(model_check_exec_failed)");
  expect(JSON.stringify([exited, threw])).not.toMatch(/someone/u);
});
