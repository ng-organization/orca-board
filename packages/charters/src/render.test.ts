import {
  parseJson,
  type AiProgramEntry,
  type RoleEntry,
} from "@orca-board/contract";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLAUDE_SECRET_READ_DENY } from "./claude-read-deny.ts";
import {
  DEFAULT_COMMON_RULES,
  DEFAULT_ROLE_CHARTERS,
  MAX_CHARTER_LINES,
  buildRoleAgentName,
  hasEmbeddedAgyEffortTier,
  renderRoleLaunchAssets,
  validateCharterText,
} from "./index.ts";
import { withTempWorld } from "./policies-agy-secret-test-fixture.ts";

const SettingsDocSchema = z.record(z.string(), z.unknown());

const BUILTIN_ROLES = [
  "liaison",
  "dispatcher",
  "verifier",
  "lead",
  "worker",
  "reviewer",
] as const;

function makeProgram(
  id: string,
  adapter: AiProgramEntry["adapter"],
  mode: AiProgramEntry["mode"],
  extra: Partial<AiProgramEntry> = {},
): AiProgramEntry {
  return {
    id,
    mode,
    defaultMachine: "m1",
    adapter,
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
    statusReporting:
      adapter === "custom" || adapter === "builtin:gemini_app"
        ? "unknown"
        : "osc7501",
    ...extra,
  };
}

function makeRole(
  id: string,
  program: AiProgramEntry,
  model: string,
  extra: Partial<RoleEntry> = {},
): RoleEntry {
  return {
    id,
    layer: 2,
    displayName: `${id} role`,
    summary: `Acts as ${id}.`,
    invocation: program.mode,
    aiProgram: program.id,
    model,
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
    ...extra,
  };
}

describe("packages/charters validation and Claude rendering", () => {
  it("validates all built-in role charters within the 150-line limit without placeholders", () => {
    expect(validateCharterText("lead", DEFAULT_COMMON_RULES)).toBeNull();
    for (const role of BUILTIN_ROLES) {
      const charter = DEFAULT_ROLE_CHARTERS[role];
      expect(charter).toBeDefined();
      expect(validateCharterText(role, charter ?? "")).toBeNull();
    }
    const tooLong = Array<string>(MAX_CHARTER_LINES + 1).fill("line").join("\n");
    expect(validateCharterText("worker", tooLong)?.reason).toContain("150");
    expect(validateCharterText("worker", "Finish {{placeholder}}")?.reason).toContain("placeholder");
  });

  it("renders Claude Code role definition with read-only tools for lead and CLI model/effort/settings", () => {
    const program = makeProgram("claude_code", "builtin:claude_code", "cli");
    const role = makeRole("lead", program, "claude-opus-5-5", {
      canSpawnChildren: true,
    });
    const assets = renderRoleLaunchAssets({
      role,
      program,
      effort: "high",
      roleDirPath: "/private/orca-role-1",
      settingsFilePath: "/private/orca-role-1/settings.json",
      cwd: "/workspace/repo",
    });
    expect(assets.agentName).toBe(buildRoleAgentName("lead"));
    expect(assets.cliArgs).toContain("--agents");
    const agents = parseJson(
      assets.cliArgs[assets.cliArgs.indexOf("--agents") + 1] ?? "",
      z.record(z.string(), z.object({ disallowedTools: z.array(z.string()) })),
    );
    expect(agents["orca-lead"]?.disallowedTools).toEqual(["Edit", "Write", "NotebookEdit"]);
    expect(assets.cliArgs).toContain("--append-system-prompt-file");
    const charterPath = assets.cliArgs[assets.cliArgs.indexOf("--append-system-prompt-file") + 1];
    expect(assets.files.find((file) => `/private/orca-role-1/${file.relativePath}` === charterPath)?.content).toContain("# Lead Charter");
    expect(assets.cliArgs).toContain("--effort");
    expect(assets.cliArgs).toContain("--permission-mode");
    expect(assets.providerEnv).toEqual({
      DISABLE_TELEMETRY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    const settings = parseJson(assets.settingsJson, SettingsDocSchema);
    expect(settings["permissions"]).toEqual({
      allow: ["Read", "Glob", "Grep", "Bash(orca *)"],
      deny: ["Edit", "Write", "NotebookEdit", ...CLAUDE_SECRET_READ_DENY],
      additionalDirectories: ["/private/orca-role-1"],
    });
  });
});

describe("packages/charters agy rendering", () => {
  it("omits --effort for tiered agy labels and never emits enableTelemetry", () => {
    expect(hasEmbeddedAgyEffortTier("Gemini 4 Neon (High)")).toBe(true);
    expect(hasEmbeddedAgyEffortTier("gemini-4-neon-low")).toBe(true);
    expect(hasEmbeddedAgyEffortTier("Gemini 4 Neon")).toBe(false);

    const program = makeProgram("agy", "builtin:agy", "cli");
    const role = makeRole("worker", program, "Gemini 4 Neon (High)", {
      toolPolicy: "worker",
    });
    const assets = renderRoleLaunchAssets({
      role,
      program,
      effort: "high",
      roleDirPath: "/private/zzzz-orca-role-1",
      settingsFilePath: "/private/zzzz-orca-role-1/settings.json",
      cwd: "/workspace/repo",
      logFilePath: "/private/zzzz-orca-role-1/agy.log",
    });
    expect(assets.files[0]?.relativePath).toBe(".agents/agents/orca-worker/agent.md");
    expect(assets.cliArgs).not.toContain("--effort");
    expect(assets.cliArgs).toContain("--log-file");
    expect(assets.settingsJson).not.toContain("enableTelemetry");
    const settings = parseJson(assets.settingsJson, SettingsDocSchema);
    expect(settings["trustedWorkspaces"]).toEqual(["/workspace/repo"]);
    expect(settings["toolPermission"]).toBe("request-review");
    expect(assets.providerEnv).toEqual({});
  });

  it("passes --effort to agy only when model label has no embedded tier", () => {
    const program = makeProgram("agy", "builtin:agy", "cli");
    const role = makeRole("reviewer", program, "Gemini 4 Carbon");
    const assets = renderRoleLaunchAssets({
      role,
      program,
      effort: "high",
      roleDirPath: "/private/zzzz-orca-role-2",
      settingsFilePath: "/private/zzzz-orca-role-2/settings.json",
      cwd: "/workspace/repo",
    });
    expect(assets.cliArgs).toContain("--effort");
    expect(assets.cliArgs).toContain("high");
    const settings = parseJson(assets.settingsJson, SettingsDocSchema);
    expect(settings["toolPermission"]).toBe("request-review");
  });
});

function expectedEmptyWorldAgySecretDeny(home: string, roleDir: string): readonly string[] {
  const targets = [
    ...SECRET_LOCATIONS.flatMap((loc) => (loc.kind === "file_name" ? [] : [`${home}/${loc.path}`])),
    `${roleDir}/hook-credential.json`,
    `${roleDir}/role-credential.json`,
  ];
  return [...new Set(targets)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((path) => `read_file(${path})`);
}

describe("renderRoleLaunchAssets verifier tool permissions", () => {
  it("allows verifier to write acceptance tests in unattended agy and claude modes while denying git push", () => {
    const agyProgram = makeProgram("agy", "builtin:agy", "cli");
    withTempWorld((world) => {
      const agyVerifier = renderRoleLaunchAssets({
        role: makeRole("verifier", agyProgram, "Gemini 4 Carbon (High)", {
          layer: 1,
          toolPolicy: "verifier",
        }),
        program: agyProgram,
        roleDirPath: world.roleDir,
        settingsFilePath: `${world.roleDir}/settings.json`,
        cwd: world.cwd,
      });
      const agySettings = parseJson(agyVerifier.settingsJson, SettingsDocSchema);
      expect(agySettings["permissions"]).toEqual({
        allow: [
          `write_file(${world.cwd})`,
          "command(orca)",
          "command(regex:pnpm test[\\w:.-]*)",
          "command(regex:pnpm run test[\\w:.-]*)",
        ],
        deny: ["command(regex:git push.*)", ...expectedEmptyWorldAgySecretDeny(world.home, world.roleDir)],
      });
      expect(agySettings["toolPermission"]).toBe("request-review");
    });

    const claudeProgram = makeProgram("claude_code", "builtin:claude_code", "cli");
    const claudeVerifier = renderRoleLaunchAssets({
      role: makeRole("verifier", claudeProgram, "claude-opus-5-5", {
        layer: 1,
        toolPolicy: "verifier",
      }),
      program: claudeProgram,
      effort: "high",
      roleDirPath: "/private/orca-role-3",
      settingsFilePath: "/private/orca-role-3/settings.json",
      cwd: "/workspace/repo",
    });
    const claudeSettings = parseJson(claudeVerifier.settingsJson, SettingsDocSchema);
    expect(claudeSettings["permissions"]).toEqual({
      allow: [
        "Read",
        "Glob",
        "Grep",
        "Edit",
        "Write",
        "Bash(orca *)",
        "Bash(pnpm test*)",
        "Bash(pnpm run test*)",
      ],
      deny: ["Bash(git push*)", ...CLAUDE_SECRET_READ_DENY],
      additionalDirectories: ["/private/orca-role-3"],
    });
  });
});

function hasAdjacentFlagPair(args: readonly string[], flag: string, value: string): boolean {
  return args.some((item, idx) => item === flag && args[idx + 1] === value);
}

describe("renderRoleLaunchAssets codex adapter", () => {
  it("maps tool policies to codex sandbox/approval flag pairs and hands the charter over as a private file, not in the arguments", () => {
    const codex = makeProgram("codex", "builtin:codex", "cli");
    const codexWorker = renderRoleLaunchAssets({
      role: makeRole("worker", codex, "gpt-5.5-codex", { toolPolicy: "worker" }),
      program: codex,
      roleDirPath: "/private/codex-role",
      settingsFilePath: "/private/codex-role/settings.json",
      cwd: "/workspace/repo",
    });
    expect(hasAdjacentFlagPair(codexWorker.cliArgs, "--model", "gpt-5.5-codex")).toBe(true);
    expect(hasAdjacentFlagPair(codexWorker.cliArgs, "--sandbox", "danger-full-access")).toBe(true);
    expect(hasAdjacentFlagPair(codexWorker.cliArgs, "--ask-for-approval", "never")).toBe(true);
    expect(codexWorker.cliArgs.join("\n")).not.toContain("# Worker Charter");
    const charterFile = codexWorker.files.find((file) => file.content.includes("# Worker Charter"));
    expect(charterFile?.mode).toBe(0o600);
    expect(Object.values(codexWorker.providerEnv)).toContain(`/private/codex-role/${charterFile?.relativePath ?? ""}`);
    expect(codexWorker.statusReporting).toBe("osc7501");

    const codexReadOnly = renderRoleLaunchAssets({
      role: makeRole("reviewer", codex, "gpt-5.5-codex", { toolPolicy: "read_only" }),
      program: codex,
      roleDirPath: "/private/codex-ro",
      settingsFilePath: "/private/codex-ro/settings.json",
      cwd: "/workspace/repo",
    });
    expect(hasAdjacentFlagPair(codexReadOnly.cliArgs, "--sandbox", "read-only")).toBe(true);
    expect(hasAdjacentFlagPair(codexReadOnly.cliArgs, "--ask-for-approval", "on-request")).toBe(true);

    const codexVerifier = renderRoleLaunchAssets({
      role: makeRole("verifier", codex, "gpt-5.5-codex", { layer: 1, toolPolicy: "verifier" }),
      program: codex,
      roleDirPath: "/private/codex-ver",
      settingsFilePath: "/private/codex-ver/settings.json",
      cwd: "/workspace/repo",
    });
    expect(hasAdjacentFlagPair(codexVerifier.cliArgs, "--sandbox", "workspace-write")).toBe(true);
    expect(hasAdjacentFlagPair(codexVerifier.cliArgs, "--ask-for-approval", "on-request")).toBe(true);
  });
});

describe("renderRoleLaunchAssets gemini_app and custom adapters", () => {
  it("renders gemini_app and custom command templates with unknown status", () => {

    const geminiApp = makeProgram("gemini_app", "builtin:gemini_app", "gemini_app");
    const geminiAssets = renderRoleLaunchAssets({
      role: makeRole("reviewer", geminiApp, "gemini-4-neon-high"),
      program: geminiApp,
      roleDirPath: "/private/gemini-role",
      settingsFilePath: "/private/gemini-role/settings.json",
      cwd: "/workspace/repo",
    });
    expect(geminiAssets.statusReporting).toBe("unknown");

    const custom = makeProgram("my_tool", "custom", "cli", {
      command: ["my-tool", "--model", "{model}"],
    });
    const customAssets = renderRoleLaunchAssets({
      role: makeRole("security_reviewer", custom, "acme-coder-1", {
        charter: "# Security Reviewer\n- Check every diff.",
      }),
      program: custom,
      roleDirPath: "/private/custom-role",
      settingsFilePath: "/private/custom-role/settings.json",
      cwd: "/workspace/repo",
    });
    expect(customAssets.command).toEqual(["my-tool", "--model", "acme-coder-1"]);
    expect(customAssets.statusReporting).toBe("unknown");
  });

  it("gives a role that extends worker the worker charter unless it brings its own (#1160)", () => {
    const agy = makeProgram("agy", "builtin:agy", "cli");
    const render = (extra: Partial<RoleEntry>): string => renderRoleLaunchAssets({
      role: makeRole("worker_complex", agy, "gemini-4-neon-high", { toolPolicy: "worker", rootRoleId: "worker", ...extra }),
      program: agy, roleDirPath: "/private/role", settingsFilePath: "/private/role/settings.json", cwd: "/workspace/repo",
    }).files[0]?.content ?? "";
    expect(render({})).toContain(DEFAULT_ROLE_CHARTERS["worker"]);
    expect(render({ charter: "# Own Charter" })).not.toContain(DEFAULT_ROLE_CHARTERS["worker"]);
  });
});
