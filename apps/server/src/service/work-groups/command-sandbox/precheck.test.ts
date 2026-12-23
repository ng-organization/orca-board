// 验收测试之外补的：几种来路的插件、没查成的几种情况、真关一次以后的清理。电脑是假的。
import { describe, expect, it } from "vitest";
import { checkCommandSandbox } from "./precheck.ts";

const CWD = "/workspace/repo/packages/app";
const CONFIG_DIR = "/home/someone/.claude";
const USER = `${CONFIG_DIR}/settings.json`;
const INSTALLED = `${CONFIG_DIR}/plugins/installed_plugins.json`;
const PLUGIN_DIR = "/opt/plugins/guard";
const PRE_TOOL_USE = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] }] };
const HOOKS_FILE = { hooks: PRE_TOOL_USE };
const EXCLUDED = { sandbox: { excludedCommands: ["docker *"] } };
const CONFLICT = { ok: false, reason: "user_settings_conflict" };
const UNREADABLE = { ok: false, reason: "user_settings_unreadable" };

interface Answer { readonly code: number | null; readonly stdout: string }
const answer = (code: number | null, stdout = ""): Answer => ({ code, stdout });

async function check(files: Readonly<Record<string, unknown>>, answers: Readonly<Record<string, Answer>> = {}) {
  const paths = Object.keys(files);
  const ran: string[] = [];
  const result = await checkCommandSandbox({
    adapter: "builtin:claude_code", cwd: CWD, claudeConfigDir: CONFIG_DIR,
    readTextFile: async (path) => Promise.resolve(path in files ? JSON.stringify(files[path]) : null),
    exec: async (argv) => {
      const program = argv[0]?.split("/").at(-1) ?? "";
      ran.push(program);
      const dir = argv[2] ?? "";
      const under = paths.filter((path) => path.startsWith(`${dir}/`));
      const defaults: Readonly<Record<string, Answer>> = {
        uname: answer(0, "Darwin\n"), claude: answer(0, "2.1.356 (Claude Code)\n"),
        git: answer(0, "/workspace/repo\n/workspace/repo/.git\n"),
        test: answer(under.length > 0 ? 0 : 1),
        find: answer(0, under.filter((path) => argv.includes("-path") ? path.endsWith("/.claude-plugin/plugin.json") : path.endsWith(".json")).join("\n")),
        "sandbox-exec": answer(1), rm: answer(0),
      };
      return Promise.resolve(answers[program] ?? defaults[program] ?? answer(127));
    },
  });
  return { result, ran };
}

describe("插件带的钩子，几种来路", () => {
  it.each<[string, string, string]>([
    ["使用者 skills 目录里的", `${CONFIG_DIR}/skills/guard`, "guard@skills-dir"],
    ["项目 skills 目录里的", `${CWD}/.claude/skills/guard`, "guard@skills-dir"],
    ["从 claude.ai 同步来的", `${CONFIG_DIR}/plugins/synced/guard`, "guard@synced"],
  ])("%s：没写就算开着，写明关掉才不算", async (name, dir, id) => {
    const files = { [`${dir}/.claude-plugin/plugin.json`]: { name: "guard" }, [`${dir}/hooks/hooks.json`]: HOOKS_FILE };
    expect((await check({ ...files, [USER]: EXCLUDED })).result, name).toEqual(CONFLICT);
    expect((await check({ ...files, [USER]: { ...EXCLUDED, enabledPlugins: { [id]: false } } })).result).toEqual({ ok: true });
  });

  it.each<[string, unknown]>([
    ["写了另一个文件", "./config/extra.json"],
    ["文件和直接写的混着", [{ PostToolUse: [] }, "./config/extra.json"]],
  ])("plugin.json 的 hooks %s，也看", async (name, hooks) => {
    const { result } = await check({
      [USER]: { ...EXCLUDED, enabledPlugins: { "guard@tools": true } },
      [INSTALLED]: { version: 2, plugins: { "guard@tools": [{ installPath: PLUGIN_DIR }] } },
      [`${PLUGIN_DIR}/.claude-plugin/plugin.json`]: { hooks },
      [`${PLUGIN_DIR}/config/extra.json`]: HOOKS_FILE,
    });
    expect(result, name).toEqual(CONFLICT);
  });
});

describe("没查成的不当成没有", () => {
  it("插件开着，却没有安装记录", async () => {
    expect((await check({ [USER]: { ...EXCLUDED, enabledPlugins: { "guard@tools": true } } })).result).toEqual(UNREADABLE);
  });

  it("JSON 没坏，样子不对", async () => {
    expect((await check({ [USER]: { sandbox: { excludedCommands: "docker *" } } })).result).toEqual(UNREADABLE);
  });

  it.each<[string, Readonly<Record<string, Answer>>]>([
    ["问主检出在哪超时了", { git: answer(null) }],
    ["没装 git", { git: answer(127) }],
    ["目录在，却列不出来", { test: answer(0), find: answer(1) }],
    ["目录在不在都没问出来", { test: answer(null) }],
  ])("%s", async (name, answers) => {
    expect((await check({}, answers)).result, name).toEqual(UNREADABLE);
  });
});

it("在仓库的子目录里起，根目录那份也看", async () => {
  const { result } = await check({ "/workspace/repo/.claude/settings.local.json": { ...EXCLUDED, ...HOOKS_FILE } });
  expect(result).toEqual(CONFLICT);
});

it("matcher 是写坏的正则，当成管 Bash", async () => {
  expect((await check({ [USER]: { ...EXCLUDED, hooks: { PreToolUse: [{ matcher: "Bash(" }] } } })).result).toEqual(CONFLICT);
});

it("真关一次没关住：不过，写出来的文件删掉", async () => {
  let asked = 0;
  const { result, ran } = await check({}, { get test() { asked += 1; return answer(asked > 1 ? 0 : 1); } });
  expect(result).toEqual({ ok: false, reason: "sandbox_exec_failed" });
  expect(ran.at(-1)).toBe("rm");
});
