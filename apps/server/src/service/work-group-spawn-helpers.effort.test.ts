import type { RoleEntry } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { appendExplicitEffortArg, resolveRoleEffort } from "./work-group-spawn-helpers.ts";

type EffortRole = Pick<RoleEntry, "effort" | "model">;

const AGY = { adapter: "builtin:agy" } as const;
const CLAUDE = { adapter: "builtin:claude_code" } as const;

function flagFor(role: EffortRole, program: typeof AGY | typeof CLAUDE): readonly string[] {
  const base = ["bin", "--model", role.model];
  const command = appendExplicitEffortArg(base, role, program);
  expect(command.slice(0, base.length)).toEqual(base);
  return command.slice(base.length);
}

describe("agy model name with its own effort tier (#1314)", () => {
  it.each([
    { model: "gemini-helium-low", effort: "medium", tier: "low" },
    { model: "gemini-4-neon-high", effort: "high", tier: "high" },
    { model: "claude-sonnet-5-5-high", effort: "medium", tier: "high" },
  ] as const)("$model with effort $effort: no flag, label says $tier", ({ model, effort, tier }) => {
    expect(flagFor({ model, effort }, AGY)).toEqual([]);
    expect(resolveRoleEffort({ model, effort }, AGY)).toBe(tier);
  });

  it("never reports the unused role effort when the model is not a known one", () => {
    const role = { model: "acme-model-medium", effort: "high" } as const;
    expect(flagFor(role, AGY)).toEqual([]);
    expect(resolveRoleEffort(role, AGY)).toBeNull();
  });
});

describe("role effort still applies", () => {
  it.each([
    { what: "agy without a tier", program: AGY, model: "gemini-helium", effort: "medium" },
    { what: "agy with -xhigh, which the shared check does not treat as a tier", program: AGY, model: "gemini-4-neon-xhigh", effort: "low" },
    { what: "Claude", program: CLAUDE, model: "claude-opus-5-5", effort: "high" },
    { what: "Claude with a tier-like suffix", program: CLAUDE, model: "claude-opus-5-5-high", effort: "low" },
  ] as const)("$what: flag and label agree", ({ program, model, effort }) => {
    expect(flagFor({ model, effort }, program)).toEqual(["--effort", effort]);
    expect(resolveRoleEffort({ model, effort }, program)).toBe(effort);
  });

  it.each([
    { program: AGY, model: "gemini-4-neon-high", label: "high" },
    { program: AGY, model: "gemini-helium", label: null },
    { program: CLAUDE, model: "claude-opus-5-5", label: null },
  ] as const)("$model without a role effort: no flag, label $label", ({ program, model, label }) => {
    expect(flagFor({ model }, program)).toEqual([]);
    expect(resolveRoleEffort({ model }, program)).toBe(label);
  });
});
