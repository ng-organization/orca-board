import { describe, expect, it } from "vitest";
import type { AiProgramEntry } from "./ai-programs.ts";
import {
  RoleTableSchema,
  isMasterPinnedRole,
  resolveRoleTargetMachine,
  type RoleEntry,
} from "./roles.ts";

function makeRole(id: string, layer: 1 | 2, extra: Partial<RoleEntry> = {}): RoleEntry {
  return {
    id,
    layer,
    displayName: `${id} role`,
    summary: `Acts as ${id}.`,
    invocation: "cli",
    aiProgram: "agy",
    model: "gemini-4-neon-high",
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
    ...extra,
  };
}

const DEFAULT_ROLES: readonly RoleEntry[] = [
  makeRole("liaison", 1),
  makeRole("dispatcher", 1, { canSpawnChildren: true }),
  makeRole("lead", 2, { canSpawnChildren: true }),
  makeRole("worker", 2, { toolPolicy: "worker", escalateQuestionsToParent: true }),
];

const REMOTE_PROGRAM: Pick<AiProgramEntry, "defaultMachine"> = { defaultMachine: "build-box" };

function withRole(id: string, extra: Partial<RoleEntry>): readonly RoleEntry[] {
  return DEFAULT_ROLES.map((entry) => (entry.id === id ? { ...entry, ...extra } : entry));
}

describe("#1854 负责人可配置到开发设备，对接和调度照旧锁在主控机", () => {
  it("角色表里把负责人写到开发设备时配置通过，默认机器解析到该设备", () => {
    const tableWithRemoteLead = withRole("lead", { machine: "build-box" });
    expect(RoleTableSchema.safeParse(tableWithRemoteLead).success).toBe(true);

    const lead = makeRole("lead", 2, { canSpawnChildren: true, machine: "build-box" });
    expect(isMasterPinnedRole(lead)).toBe(false);
    expect(resolveRoleTargetMachine(lead, REMOTE_PROGRAM)).toBe("build-box");

    const leadWithoutMachine = makeRole("lead", 2, { canSpawnChildren: true });
    expect(resolveRoleTargetMachine(leadWithoutMachine, REMOTE_PROGRAM)).toBe("build-box");
  });

  it("负责人的 fallback 写到开发设备时配置同样通过", () => {
    const tableWithRemoteFallback = withRole("lead", {
      fallbacks: [{ id: "dev_alt", order: 1, machine: "build-box" }],
    });
    expect(RoleTableSchema.safeParse(tableWithRemoteFallback).success).toBe(true);
  });

  it("对接写到别的设备时配置照旧报错，且默认机器解析仍回 m1", () => {
    const result = RoleTableSchema.safeParse(withRole("liaison", { machine: "build-box" }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join(" ")).toMatch(/\bm1\b/u);
    }

    const fallbackResult = RoleTableSchema.safeParse(
      withRole("liaison", { fallbacks: [{ id: "dev_alt", order: 1, machine: "build-box" }] }),
    );
    expect(fallbackResult.success).toBe(false);

    const liaison = makeRole("liaison", 1);
    expect(isMasterPinnedRole(liaison)).toBe(true);
    expect(resolveRoleTargetMachine(liaison, REMOTE_PROGRAM)).toBe("m1");
  });

  it("调度写到别的设备时配置照旧报错，且默认机器解析仍回 m1", () => {
    const result = RoleTableSchema.safeParse(withRole("dispatcher", { machine: "build-box" }));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join(" ")).toMatch(/\bm1\b/u);
    }

    const fallbackResult = RoleTableSchema.safeParse(
      withRole("dispatcher", { fallbacks: [{ id: "dev_alt", order: 1, machine: "build-box" }] }),
    );
    expect(fallbackResult.success).toBe(false);

    const dispatcher = makeRole("dispatcher", 1, { canSpawnChildren: true });
    expect(isMasterPinnedRole(dispatcher)).toBe(true);
    expect(resolveRoleTargetMachine(dispatcher, REMOTE_PROGRAM)).toBe("m1");
  });
});
