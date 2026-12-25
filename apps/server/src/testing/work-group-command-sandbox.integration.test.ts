// 验收测试：带沙箱起审查的接线。真后台 + 假设备，只经 HTTP 起角色，看返回、写到设备上的设置和章程、启动命令。
// 两台后台各配一台假设备：`on` 的审查开着 command_sandbox，`off` 的没写（今天的样子，用来逐字对照）。
import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { COMMAND_SANDBOX_CHARTER } from "@orca-board/charters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { DEVICE_HOME } from "./work-group-device-fs-test-fixture.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import {
  FAKE_TRACE, bootSandboxWorld, comparable, launched, outputDirs, spawnRole, type SandboxWorld,
} from "./work-group-command-sandbox-test-fixture.ts";

let on: SandboxWorld;
let off: SandboxWorld;

beforeAll(async () => {
  on = await bootSandboxWorld(true);
  off = await bootSandboxWorld(false);
});

afterAll(runCleanups);

const OutputSchema = z.looseObject({ commandSandbox: z.unknown().optional(), aiProgram: z.string() });
const output = (text: string): z.infer<typeof OutputSchema> => parseJson(text, OutputSchema);

const SettingsSchema = z.looseObject({
  env: z.record(z.string(), z.string()).optional(),
  sandbox: z.looseObject({
    enabled: z.boolean(),
    failIfUnavailable: z.boolean(),
    network: z.looseObject({ deniedDomains: z.array(z.string()) }),
    filesystem: z.looseObject({ denyWrite: z.array(z.string()), allowWrite: z.array(z.string()) }),
    credentials: z.looseObject({ files: z.array(z.looseObject({ path: z.string(), mode: z.string() })) }),
  }).optional(),
});

const settingsOf = (world: SandboxWorld, run: Parameters<typeof launched>[1]): z.infer<typeof SettingsSchema> =>
  parseJson(launched(world, run).settings, SettingsSchema);

/** `/tmp` 在 macOS 上是链接，写哪一种都算。 */
const plain = (path: string): string => path.replace(/^\/private(?=\/tmp\/)/u, "");

function only<T>(list: readonly T[], what: string): T {
  const [first] = list;
  if (first === undefined || list.length !== 1) throw new Error(`${what}应当正好一条，实际 ${String(list.length)} 条`);
  return first;
}

describe("六样都过：带沙箱起（「做什么」第 2、4、5、6 条接进起角色这条路）", () => {
  it("设置、章程、产出目录、返回都带上；查的是要起它的那台电脑", async () => {
    const before = on.argvs().length;
    const { res, runs, worktree } = await spawnRole(on);
    expect(res.status, res.text).toBe(200);
    expect(output(res.text).commandSandbox).toEqual({ enabled: true });
    const run = only(runs, "起终端");
    const { roleDir, outputDir, charter, left } = launched(on, run);
    const settings = settingsOf(on, run);
    expect(settings.sandbox, "role-settings.json 里没有 sandbox").toBeDefined();
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
    expect(settings.sandbox?.filesystem.denyWrite.map(plain)).toEqual(expect.arrayContaining([
      worktree.worktreePath, `${DEVICE_HOME}/repos/app/.git`, roleDir,
    ]));
    expect(settings.sandbox?.filesystem.allowWrite.map(plain)).toEqual([outputDir]);
    expect(Object.keys(settings.env ?? {})).toEqual(["CLAUDE_CODE_TMPDIR"]);
    expect(plain(settings.env?.["CLAUDE_CODE_TMPDIR"] ?? "")).toBe(outputDir);
    expect((settings.env?.["CLAUDE_CODE_TMPDIR"] ?? "").length).toBeLessThanOrEqual(33);
    expect(settings.sandbox?.network.deniedDomains).toEqual(expect.arrayContaining(["github.com", "*.github.com", "example.com"]));

    // #1449 的密钥名单：按主目录写的每一处都逐条不许读。
    const denied = (settings.sandbox?.credentials.files ?? []).filter((file) => file.mode === "deny")
      .map((file) => file.path.replace(`${DEVICE_HOME}/`, "~/"));
    const listed = SECRET_LOCATIONS.flatMap((location) => (location.kind === "file_name" ? [] : [`~/${location.path}`]));
    expect(listed.filter((path) => !denied.includes(path))).toEqual([]);

    expect(charter).toContain(COMMAND_SANDBOX_CHARTER);
    expect(left(outputDir), "产出目录没建").toContain(outputDir);
    expect(on.h.spawn.devices.fs.get("m1", outputDir)?.mode).toBe(0o700);
    const programs = on.argvs().slice(before).map((argv) => posix.basename(argv[0] ?? ""));
    expect(programs).toEqual(expect.arrayContaining(["claude", "sandbox-exec"]));
  });

  it("权限清单、启动命令跟不开时一样：沙箱只多两段设置和一段章程", async () => {
    const [left, right] = [await spawnRole(on, { name: "same-1" }), await spawnRole(off, { name: "same-1" })];
    const strip = (world: SandboxWorld, run: Parameters<typeof launched>[1]) => {
      const { settings, charter, argv, roleDir } = launched(world, run);
      const rest = Object.fromEntries(Object.entries(parseJson(settings, z.record(z.string(), z.unknown())))
        .filter(([key]) => key !== "sandbox" && key !== "env"));
      return JSON.stringify({ rest, argv, charter: charter.replace(COMMAND_SANDBOX_CHARTER, "").trim() }).replaceAll(roleDir, "<role-dir>");
    };
    expect(strip(on, only(left.runs, "起终端"))).toBe(strip(off, only(right.runs, "起终端")));
  });

  it("起出来的设置同时带 .antigravity-oauth-token. 前缀的读禁止项与沙箱禁读项（#1912）", async () => {
    const { res, runs } = await spawnRole(on);
    expect(res.status, res.text).toBe(200);
    const raw = launched(on, only(runs, "起终端")).settings;
    const doc = parseJson(raw, z.looseObject({
      permissions: z.object({ deny: z.array(z.string()) }),
      sandbox: z.looseObject({ credentials: z.looseObject({ files: z.array(z.looseObject({ path: z.string(), mode: z.string() })) }) }),
    }));
    expect(doc.permissions.deny).toEqual(expect.arrayContaining([
      "Read(//**/antigravity-oauth-token)",
      "Read(//**/.antigravity-oauth-token.*)",
    ]));
    expect(doc.sandbox.credentials.files).toEqual(expect.arrayContaining([
      { path: "/**/antigravity-oauth-token", mode: "deny" },
      { path: "/**/.antigravity-oauth-token.*", mode: "deny" },
    ]));
  });

  it("起出来的设置同时带补充四类密钥位置的读禁止项与沙箱禁读项（#1912）", async () => {
    const spawned = await spawnRole(on, { name: "extra-secrets-1912" });
    expect(spawned.res.status).toBe(200);
    const run = only(spawned.runs, "起终端");
    const denyRules = parseJson(
      launched(on, run).settings,
      z.looseObject({ permissions: z.object({ deny: z.array(z.string()) }) }),
    ).permissions.deny;
    const sandboxFiles = settingsOf(on, run).sandbox?.credentials.files ?? [];
    expect(denyRules).toEqual(expect.arrayContaining([
      "Read(//**/antigravity-oauth-token.tmp-*)",
      "Read(//**/.credentials.json)",
      "Read(//**/.credentials.json.*)",
      "Read(//**/antigravity-oauth-token-unified)",
      "Read(//**/antigravity-oauth-token-unified.tmp-*)",
      "Read(~/.gemini/jetski-standalone-oauth-token)",
    ]));
    expect(denyRules).not.toContain("Read(//**/jetski-standalone-oauth-token)");
    expect(denyRules).not.toContain("Read(//**/antigravity-oauth-token.md)");
    expect(sandboxFiles).toEqual(expect.arrayContaining([
      { path: "/**/antigravity-oauth-token.tmp-*", mode: "deny" },
      { path: "/**/.credentials.json", mode: "deny" },
      { path: "/**/.credentials.json.*", mode: "deny" },
      { path: "/**/antigravity-oauth-token-unified", mode: "deny" },
      { path: "/**/antigravity-oauth-token-unified.tmp-*", mode: "deny" },
      { path: "~/.gemini/jetski-standalone-oauth-token", mode: "deny" },
    ]));
    expect(sandboxFiles.map((item) => item.path)).not.toContain("/**/jetski-standalone-oauth-token");
    expect(sandboxFiles.map((item) => item.path)).not.toContain("/**/antigravity-oauth-token.md");
  });
});

interface Refusal {
  readonly name: string;
  readonly reason: string;
  readonly extra?: Readonly<Record<string, unknown>>;
  /** 在这台假设备上弄出这一条不过；返回用完还原的办法。 */
  readonly arrange?: (world: SandboxWorld, worktreePath: string) => () => void;
}

function withMac(change: Partial<SandboxWorld["mac"]>): NonNullable<Refusal["arrange"]> {
  return (world) => {
    const before = { ...world.mac };
    Object.assign(world.mac, change);
    return () => { Object.assign(world.mac, before); };
  };
}

function withFiles(files: (worktreePath: string) => Readonly<Record<string, string>>): NonNullable<Refusal["arrange"]> {
  return (world, worktreePath) => {
    const { fs } = world.h.spawn.devices;
    const written = Object.entries(files(worktreePath));
    for (const [path, text] of written) fs.write("m1", path, Buffer.from(text, "utf8"));
    return () => { for (const [path] of written) fs.remove("m1", path); };
  };
}

const USER_SETTINGS = `${DEVICE_HOME}/.claude/settings.json`;
const BASH_HOOK = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } });
const EXCLUDED = JSON.stringify({ sandbox: { excludedCommands: ["touch *"] } });
const PROXY = JSON.stringify({ sandbox: { network: { socksProxyPort: 1080 } } });

const REFUSALS: readonly Refusal[] = [
  // 第 1 样：备选换成 agy 的不算。
  { name: "审查落到 agy 备选上", reason: "not_claude", extra: { role: "rv_agy" } },
  { name: "Linux", reason: "not_macos", arrange: withMac({ os: "Linux" }) },
  { name: "claude 版本低", reason: "claude_too_old", arrange: withMac({ claudeVersion: { stdout: "2.1.340 (Claude Code)\n" } }) },
  {
    name: "claude 版本问不出来", reason: "claude_version_unknown",
    arrange: withMac({ claudeVersion: { code: 1, stderr: `claude: ${FAKE_TRACE}@example.com\n` } }),
  },
  {
    name: "使用者有 Bash 钩子、主检出那份又有排除名单", reason: "user_settings_conflict",
    arrange: withFiles(() => ({ [USER_SETTINGS]: BASH_HOOK, [`${DEVICE_HOME}/repos/app/.claude/settings.local.json`]: EXCLUDED })),
  },
  {
    name: "工作树里的设置走了自己的代理", reason: "user_proxy_port",
    arrange: withFiles((cwd) => ({ [`${cwd}/.claude/settings.json`]: PROXY })),
  },
  {
    name: "换号起的：那个号的设置目录里有代理", reason: "user_proxy_port", extra: { role: "rv_account" },
    arrange: withFiles(() => ({ [`${DEVICE_HOME}/.claude-swap-backup/sessions/2-someone-example-com/settings.json`]: PROXY })),
  },
  {
    name: "设置文件读不懂", reason: "user_settings_unreadable",
    arrange: withFiles(() => ({ [USER_SETTINGS]: `{ ${FAKE_TRACE}` })),
  },
  { name: "外面已经套了一层沙箱", reason: "sandbox_exec_failed", arrange: withMac({ probeCode: 71 }) },
];

/** 两台后台照同一个请求各起一次：开着开关的那台起出来要跟关着的逐字一样。返回前者返回里的 `commandSandbox`。 */
async function refused(
  { extra = {}, arrange }: Refusal, name: string, request: Readonly<Record<string, unknown>> = {},
): Promise<unknown> {
  const restore = [on, off].map((world) => arrange?.(world, `${DEVICE_HOME}/trees/${name}`));
  try {
    const shared = { name, ...extra, ...request };
    const [mine, today] = [await spawnRole(on, shared), await spawnRole(off, shared)];
    expect(mine.res.status, mine.res.text).toBe(200);
    expect(today.res.status, today.res.text).toBe(200);
    expect(output(today.res.text), "开关关着的返回里不带这一项").not.toHaveProperty("commandSandbox");
    const [run, todayRun] = [only(mine.runs, "起终端"), only(today.runs, "起终端")];
    expect(comparable(on, run)).toBe(comparable(off, todayRun));
    const { outputDir, settings, charter, left, machine } = launched(on, run);
    expect(settings.length, "没找到写下去的设置").toBeGreaterThan(0);
    expect(left(outputDir)).toEqual([]);
    expect(outputDirs(on, machine).filter((dir) => dir.startsWith(outputDir))).toEqual([]);
    expect(mine.res.text).not.toContain(FAKE_TRACE);
    expect(charter).not.toContain(COMMAND_SANDBOX_CHARTER);
    return output(mine.res.text).commandSandbox;
  } finally {
    for (const undo of restore) undo?.();
  }
}

describe("标准 3 后半：查不过就照今天的样子起，逐字一样，返回里说清为什么", () => {
  it.each(REFUSALS.map((item, index) => ({ ...item, tag: `no-${String(index)}` })))("$name → $reason", async (item) => {
    expect(await refused(item, item.tag)).toEqual({ enabled: false, reason: item.reason });
  });

  it("没给工作目录 → no_working_directory", async () => {
    const reason = "no_working_directory";
    expect(await refused({ name: "没给工作目录", reason }, "no-cwd", { worktree: undefined })).toEqual({ enabled: false, reason });
  });

  it("agy 备选那次确实起的是 agy", async () => {
    const { res, runs } = await spawnRole(on, { role: "rv_agy" });
    expect(output(res.text).aiProgram).toBe("agy");
    expect(only(runs, "起终端").params.argv[0]).toContain("agy");
  });
});

describe("标准 1：开关没开的角色，不查也不建东西", () => {
  it.each([
    { label: "开关关着的审查", world: () => off, role: "reviewer" },
    { label: "同一台后台上的验收（Claude 起的别的角色）", world: () => on, role: "verifier" },
  ])("$label", async ({ world, role }) => {
    const before = world().argvs().length;
    const { res, runs } = await spawnRole(world(), { role });
    expect(res.status, res.text).toBe(200);
    expect(output(res.text)).not.toHaveProperty("commandSandbox");
    const run = only(runs, "起终端");
    const settings = settingsOf(world(), run);
    expect(settings.sandbox).toBeUndefined();
    expect(settings.env).toBeUndefined();
    const { outputDir, charter, left } = launched(world(), run);
    expect(charter).not.toContain(COMMAND_SANDBOX_CHARTER);
    expect(left(outputDir)).toEqual([]);
    expect(world().argvs().slice(before).filter((argv) => argv.some((arg) => arg.includes("sandbox-exec")))).toEqual([]);
  });
});
