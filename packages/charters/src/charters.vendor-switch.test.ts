import type { AiProgramAdapter, AiProgramEntry, RoleEntry, RoleId } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { renderRoleLaunchAssets } from "./index.ts";

const TARGET_ROLES: readonly RoleId[] = ["reviewer", "verifier", "side_reviewer"];
const UNCHANGED_ROLES: readonly RoleId[] = ["liaison", "dispatcher", "lead", "worker"];
const DIFFERENT_VENDOR_PHRASE = /different(?:\s+model)?\s+vendor|不同(?:模型)?厂商|不同家/iu;

const ADAPTER_PROGRAMS: readonly AiProgramEntry[] = [
  {
    id: "claude_code",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:claude_code",
    statusReporting: "osc7501",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  },
  {
    id: "agy",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:agy",
    statusReporting: "osc7501",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  },
  {
    id: "codex",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "builtin:codex",
    statusReporting: "osc7501",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  },
  {
    id: "gemini_app",
    mode: "gemini_app",
    defaultMachine: "m1",
    adapter: "builtin:gemini_app",
    statusReporting: "unknown",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  },
  {
    id: "custom_cli",
    mode: "cli",
    defaultMachine: "m1",
    adapter: "custom",
    command: ["custom-agent", "--model", "{model}"],
    statusReporting: "unknown",
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  },
];

function findRole(roles: readonly RoleEntry[], roleId: RoleId): RoleEntry {
  const found = roles.find((entry) => entry.id === roleId);
  if (found === undefined) throw new Error(`missing role ${roleId}`);
  return found;
}

function renderDeliveredText(role: RoleEntry, program: AiProgramEntry): string {
  const adaptedRole: RoleEntry = {
    ...role,
    invocation: program.mode,
    aiProgram: program.id,
  };
  const rendered = renderRoleLaunchAssets({
    role: adaptedRole,
    program,
    roleDirPath: "/workspace/.orca-role",
    settingsFilePath: "/workspace/.orca-role/settings.json",
    cwd: "/workspace/repo",
  });
  expect(rendered.files.length, `${role.id} on ${program.adapter}`).toBeGreaterThan(0);
  for (const file of rendered.files) {
    expect(file.content.split(/\r?\n/u).length, `${role.id} on ${program.adapter} line limit`).toBeLessThanOrEqual(150);
  }
  return rendered.files.map((file) => file.content).join("\n");
}

interface CharterMatrixCase {
  readonly roleId: RoleId;
  readonly adapter: AiProgramAdapter;
  readonly program: AiProgramEntry;
  readonly switchOn: boolean;
}

const CHARTER_MATRIX: readonly CharterMatrixCase[] = TARGET_ROLES.flatMap((roleId) =>
  ADAPTER_PROGRAMS.flatMap((program) =>
    [true, false].map((switchOn) => ({
      roleId,
      adapter: program.adapter,
      program,
      switchOn,
    })),
  ),
);

function switchOverrideToml(roleId: RoleId, switchOn: boolean): string {
  if (switchOn) {
    const peer = roleId === "side_reviewer" ? "liaison" : "worker";
    return `[roles.${roleId}]\nmust_differ_vendor_from = [${JSON.stringify(peer)}]\n`;
  }
  return `[roles.${roleId}]\nmust_differ_vendor_from = []\n`;
}

describe("不变量：审查、验收、独立审查实际写给角色的全部说明随 must_differ_vendor_from 同步增删跨厂商要求", () => {
  it.each(CHARTER_MATRIX)(
    "角色 $roleId 在 $adapter 下 switchOn=$switchOn 时交付文本与开关一致",
    async ({ roleId, program, switchOn }) => {
      const loaded = await loadOrchestrationConfig({
        localOverrideToml: switchOverrideToml(roleId, switchOn),
      });
      const role = findRole(loaded.roles, roleId);
      const delivered = renderDeliveredText(role, program);
      expect(
        DIFFERENT_VENDOR_PHRASE.test(delivered),
        `${roleId} (${program.adapter}, switchOn=${String(switchOn)}):\n${delivered}`,
      ).toBe(switchOn);
    },
  );
});

describe("默认编排表与单角色开关覆盖", () => {
  it("默认开关开着时，审查、验收、独立审查交付给角色的文件都明确要求使用不同厂商模型", async () => {
    const loaded = await loadOrchestrationConfig();
    for (const roleId of TARGET_ROLES) {
      const role = findRole(loaded.roles, roleId);
      for (const program of ADAPTER_PROGRAMS) {
        const delivered = renderDeliveredText(role, program);
        expect(DIFFERENT_VENDOR_PHRASE.test(delivered), `${roleId} on ${program.adapter}`).toBe(true);
      }
    }
  });

  it("只把 must_differ_vendor_from 写空而不改 summary 和 charter 时，带简介头部的适配器与纯章程适配器都不再出现不同厂商字样", async () => {
    const loaded = await loadOrchestrationConfig({
      localOverrideToml: [
        "[roles.reviewer]",
        "must_differ_vendor_from = []",
        "[roles.verifier]",
        "must_differ_vendor_from = []",
        "[roles.side_reviewer]",
        "must_differ_vendor_from = []",
      ].join("\n"),
    });
    for (const roleId of TARGET_ROLES) {
      const role = findRole(loaded.roles, roleId);
      expect(DIFFERENT_VENDOR_PHRASE.test(role.summary), `${roleId} summary: ${role.summary}`).toBe(false);
      for (const program of ADAPTER_PROGRAMS) {
        const delivered = renderDeliveredText(role, program);
        expect(DIFFERENT_VENDOR_PHRASE.test(delivered), `${roleId} on ${program.adapter}:\n${delivered}`).toBe(false);
      }
    }
  });

  it("只关掉其中一个角色时，另外两个角色交付给角色的文本仍保留不同厂商要求，其他非审查角色不受影响", async () => {
    const loaded = await loadOrchestrationConfig({
      localOverrideToml: "[roles.reviewer]\nmust_differ_vendor_from = []\n",
    });
    const agyProgram = ADAPTER_PROGRAMS.find((entry) => entry.adapter === "builtin:agy");
    if (agyProgram === undefined) throw new Error("missing agy program");

    expect(DIFFERENT_VENDOR_PHRASE.test(renderDeliveredText(findRole(loaded.roles, "reviewer"), agyProgram))).toBe(false);
    expect(DIFFERENT_VENDOR_PHRASE.test(renderDeliveredText(findRole(loaded.roles, "verifier"), agyProgram))).toBe(true);
    expect(DIFFERENT_VENDOR_PHRASE.test(renderDeliveredText(findRole(loaded.roles, "side_reviewer"), agyProgram))).toBe(
      true,
    );

    for (const roleId of UNCHANGED_ROLES) {
      const delivered = renderDeliveredText(findRole(loaded.roles, roleId), agyProgram);
      expect(delivered.trim().length, roleId).toBeGreaterThan(0);
    }
  });
});
