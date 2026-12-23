import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  AI_PROGRAM_ADAPTERS,
  AI_PROGRAM_MODES,
  AiProgramEntrySchema,
  RoleEntrySchema,
  TOOL_POLICIES,
  type AiProgramAdapter,
  type AiProgramEntry,
  type ToolPolicy,
} from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderRoleLaunchAssets, type RenderedRoleLaunchAssets } from "./index.ts";

// 同一台机器上别的账号看进程列表就能读到启动参数，所以使用者写的东西一个字都不许进去（ADR 0018）。
// 家数从契约的清单里取：以后加新的 AI，这里自动多渲染一家。

const ROLE_DIR = "/private/orca-role-privacy";
const COMMON_MARK = "MARK-COMMON-RULES";
const CHARTER_MARK = "MARK-ROLE-CHARTER";
const SUMMARY_MARK = "MARK-ROLE-SUMMARY";
const COMMON_RULES = `# 通用规矩 ${COMMON_MARK}\n- **先说结论。**后文：“引号” "双" '单' \`反引号\``;
const ROLE_CHARTER = `# 章程 ${CHARTER_MARK}\n- $HOME $(id) \${X} 反斜杠 \\n \\\\ """三双""" '''三单''' #井号\n\n最后一行。`;

function programFor(adapter: AiProgramAdapter): AiProgramEntry {
  for (const mode of AI_PROGRAM_MODES) {
    const parsed = AiProgramEntrySchema.safeParse({
      id: "some_ai", mode, adapter, command: ["some-ai", "--model", "{model}"], modelVendorRules: { some: "vendor" },
    });
    if (parsed.success) return parsed.data;
  }
  throw new Error(`清单里的 ${adapter} 拼不出一条合格的程序`);
}

function render(adapter: AiProgramAdapter, toolPolicy: ToolPolicy = "read_only"): RenderedRoleLaunchAssets {
  const program = programFor(adapter);
  const role = RoleEntrySchema.parse({
    id: "privacy_probe", layer: 2, displayName: "Probe", summary: `Probe ${SUMMARY_MARK}`,
    invocation: program.mode, aiProgram: program.id, model: "some-model-1", canSpawnChildren: false,
    mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy, charter: ROLE_CHARTER,
  });
  return renderRoleLaunchAssets({
    role, program, roleDirPath: ROLE_DIR, settingsFilePath: posix.join(ROLE_DIR, "role-settings.json"),
    cwd: "/workspace/repo", charter: { commonRules: COMMON_RULES },
  });
}

const HookHandlerSchema = z.strictObject({
  type: z.literal("command"),
  command: z.string(),
  additionalContextLimit: z.number().optional(),
  timeout: z.number().optional(),
  async: z.boolean().optional(),
});
const HookGroupSchema = z.strictObject({ matcher: z.string().optional(), hooks: z.tuple([HookHandlerSchema]) });
type HookGroup = z.infer<typeof HookGroupSchema>;
const HookConfigSchema = z.strictObject({
  SessionStart: z.tuple([HookGroupSchema]),
  state: z.record(z.string(), z.strictObject({ trusted_hash: z.string() })),
});

/** 启动参数里第一条 SessionStart 钩子在 codex 里的键（codex 0.150 到 0.180 实测一样）。 */
const SESSION_HOOK_KEY = "/<session-flags>/config.toml:session_start:0:0";

/** codex 认钩子的算法：补上默认值、键排好序的 JSON 取 sha256。官方没写，是拿真 codex 报出来的值对出来的。 */
function codexHookHash({ matcher, hooks: [hook] }: HookGroup): string {
  const canonical = JSON.stringify({
    event_name: "session_start",
    hooks: [{
      ...(hook.additionalContextLimit !== undefined ? { additionalContextLimit: hook.additionalContextLimit } : {}),
      async: hook.async ?? false, command: hook.command, timeout: hook.timeout ?? 600, type: hook.type,
    }],
    ...(matcher !== undefined ? { matcher } : {}),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function valuesAfter(args: readonly string[], ...flags: readonly string[]): string[] {
  return args.flatMap((value, idx) => (flags.includes(args[idx - 1] ?? "") ? [value] : []));
}

function codexHookConfig(args: readonly string[]): z.infer<typeof HookConfigSchema> {
  const merged: Record<string, unknown> = {};
  for (const value of valuesAfter(args, "--config", "-c")) {
    const hooks: unknown = parseToml(value)["hooks"];
    if (typeof hooks === "object" && hooks !== null) Object.assign(merged, hooks);
  }
  return HookConfigSchema.parse(merged);
}

describe("启动参数里不出现使用者写的东西", () => {
  it.each(AI_PROGRAM_ADAPTERS)("%s：通用规矩、章程、简介都不进启动参数，章程照样写进只有自己能读的文件", (adapter) => {
    for (const toolPolicy of TOOL_POLICIES) {
      const assets = render(adapter, toolPolicy);
      const launchText = [...assets.command, ...assets.cliArgs].join("\n");
      const leaked = [COMMON_MARK, CHARTER_MARK, SUMMARY_MARK].filter((mark) => launchText.includes(mark));
      expect(leaked, `${adapter}（${toolPolicy}）的启动参数里漏了`).toEqual([]);
      const charterFiles = assets.files.filter((file) => file.content.includes(CHARTER_MARK));
      expect(charterFiles.map((file) => file.mode)).toEqual([0o600]);
      expect(charterFiles[0]?.content).toContain(COMMON_RULES);
      expect(charterFiles[0]?.content).toContain(ROLE_CHARTER);
    }
  });
});

describe("codex 章程由启动钩子从文件读", () => {
  it("钩子读的正是角色目录里的章程文件，路径走环境变量，内容一字不差、不截断", () => {
    const assets = render("builtin:codex");
    const [group] = codexHookConfig(assets.cliArgs).SessionStart;
    const [hook] = group.hooks;
    const envName = /^cat "\$([A-Z][A-Z0-9_]*)"$/u.exec(hook.command)?.[1] ?? "";
    const charterPath = assets.providerEnv[envName] ?? "";
    const file = assets.files.find((item) => posix.join(ROLE_DIR, item.relativePath) === charterPath);
    expect(file?.mode).toBe(0o600);
    expect(file?.content.replace(/\n$/u, "")).toBe(`${COMMON_RULES}\n\n${ROLE_CHARTER}`);
    expect(hook.additionalContextLimit).toBe(0);
    expect(hook.async ?? false).toBe(false);
  });

  it("新开、清空、压缩以后各给一份章程，续接和分叉不重复给", () => {
    const [{ matcher }] = codexHookConfig(render("builtin:codex").cliArgs).SessionStart;
    const pattern = new RegExp(`^(?:${matcher ?? ".*"})$`, "u");
    const fired = ["startup", "resume", "clear", "compact", "fork"].filter((source) => pattern.test(source));
    expect(fired).toEqual(["startup", "clear", "compact"]);
  });

  it("只信任这一条钩子，信任哈希跟钩子对得上，不整个绕过信任", () => {
    const command = 'cat "$ORCA_CHARTER_FILE"';
    const base = { type: "command", command, additionalContextLimit: 0 } as const;
    // 下面三个值是真 codex 报出来的，先证明上面的算法没写错。
    expect(codexHookHash({ hooks: [base] })).toBe("sha256:6a350c9a64fcf18331cafed1ed33bf7b763052920dba9c8eab113032c5b925f4");
    expect(codexHookHash({ matcher: "startup|clear|compact", hooks: [base] })).toBe("sha256:7c7260c7860d89a9ede477c61411de462fad9ba0815e151963e9346e53570880");
    expect(codexHookHash({ matcher: "startup|clear|compact", hooks: [{ ...base, timeout: 30 }] })).toBe("sha256:0329fb545f35134f662155cbe657d76745b1c62cb1925125cf93443fef3a355d");

    const { cliArgs } = render("builtin:codex");
    const { SessionStart: [group], state } = codexHookConfig(cliArgs);
    expect(state).toEqual({ [SESSION_HOOK_KEY]: { trusted_hash: codexHookHash(group) } });
    expect(cliArgs.filter((arg) => arg.startsWith("--dangerously"))).toEqual([]);
  });

  it.each([
    ["read_only", "read-only", "on-request"],
    ["verifier", "workspace-write", "on-request"],
    ["worker", "danger-full-access", "never"],
  ] as const)("%s 的沙箱和批准参数不变", (toolPolicy, sandbox, approval) => {
    const { cliArgs } = render("builtin:codex", toolPolicy);
    expect(valuesAfter(cliArgs, "--sandbox", "-s")).toEqual([sandbox]);
    expect(valuesAfter(cliArgs, "--ask-for-approval", "-a")).toEqual([approval]);
    const configKeys = valuesAfter(cliArgs, "--config", "-c").flatMap((value) => Object.keys(parseToml(value)));
    expect(configKeys.filter((key) => /^(?:sandbox|approval|permissions|default_permissions)/u.test(key))).toEqual([]);
  });
});
