// 市场装的插件，钩子可以只写在市场清单里它那一条上（https://code.claude.com/docs/en/plugins-reference）。电脑是假的。
import { describe, expect, it } from "vitest";
import { checkCommandSandbox } from "./precheck.ts";

const CONFIG_DIR = "/home/someone/.claude";
const PLUGINS = `${CONFIG_DIR}/plugins`;
const MARKET = "/srv/market";
const LIST = `${MARKET}/.claude-plugin/marketplace.json`;
const HOOK = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] }] };
const SETTINGS = { sandbox: { excludedCommands: ["docker *"] }, enabledPlugins: { "guard@tools": true } };
const INSTALLED = { version: 2, plugins: { "guard@tools": [{ installPath: "/opt/plugins/guard" }] } };
const KNOWN = { tools: { installLocation: MARKET } };
const listed = (entry: Readonly<Record<string, unknown>>) => ({ name: "tools", plugins: [{ name: "guard", source: "./guard", ...entry }] });
const CONFLICT = { ok: false, reason: "user_settings_conflict" };
const UNREADABLE = { ok: false, reason: "user_settings_unreadable" };

/** 值是字符串的原样给（坏 JSON）；null 是「在，但读不了」。 */
async function check(extra: Readonly<Record<string, unknown>>) {
  const files: Readonly<Record<string, unknown>> = {
    [`${CONFIG_DIR}/settings.json`]: SETTINGS, [`${PLUGINS}/installed_plugins.json`]: INSTALLED, ...extra,
  };
  return checkCommandSandbox({
    adapter: "builtin:claude_code", cwd: "/workspace/repo", claudeConfigDir: CONFIG_DIR,
    readTextFile: (path) => {
      const value = files[path];
      if (value === null) return Promise.reject(new Error("EACCES"));
      if (value === undefined) return Promise.resolve(null);
      return Promise.resolve(typeof value === "string" ? value : JSON.stringify(value));
    },
    exec: (argv) => {
      const program = argv[0]?.split("/").at(-1) ?? "";
      const stdout: Readonly<Record<string, string>> = { uname: "Darwin\n", claude: "2.1.356\n", git: "/workspace/repo\n/workspace/repo/.git\n" };
      return Promise.resolve({ code: program === "test" || program === "sandbox-exec" ? 1 : 0, stdout: stdout[program] ?? "" });
    },
  });
}

const known = `${PLUGINS}/known_marketplaces.json`;

describe("开着的市场插件，清单里它那一条的钩子也看", () => {
  it.each<[string, unknown]>([["直接写的", HOOK], ["混在一串里", [HOOK]]])("条目的钩子（%s）管 Bash：不过", async (name, hooks) => {
    expect(await check({ [known]: KNOWN, [LIST]: listed({ hooks }) }), name).toEqual(CONFLICT);
  });

  it("条目没钩子、清单写成单个 .json 文件的市场：过", async () => {
    expect(await check({ [known]: KNOWN, [LIST]: listed({}) })).toEqual({ ok: true });
    const file = "/srv/cache/tools.json";
    expect(await check({ [known]: { tools: { installLocation: file } }, [file]: listed({ hooks: HOOK }) })).toEqual(CONFLICT);
  });
});

describe("登记过或声明过的市场，清单读不到、没这一条：没查成", () => {
  it.each<[string, Readonly<Record<string, unknown>>]>([
    ["清单文件不在", { [known]: KNOWN }],
    ["清单读不了", { [known]: KNOWN, [LIST]: null }],
    ["清单是坏 JSON", { [known]: KNOWN, [LIST]: "{ " }],
    ["清单里没这一条", { [known]: KNOWN, [LIST]: { name: "tools", plugins: [] } }],
    ["登记表读不了", { [known]: null }],
    ["登记表是坏 JSON", { [known]: "{ " }],
    ["设置里声明了、登记表里没有", { [`${CONFIG_DIR}/settings.json`]: { ...SETTINGS, extraKnownMarketplaces: { tools: {} } } }],
    ["claude.ai 托管的市场那张表里有", { [`${PLUGINS}/known_marketplaces_claudeai.json`]: { tools: {} } }],
  ])("%s", async (name, files) => {
    expect(await check(files), name).toEqual(UNREADABLE);
  });

  it("两处都没提过的市场（Claude 不加载它的插件）：不算", async () => {
    expect(await check({})).toEqual({ ok: true });
    expect(await check({ [known]: { other: { installLocation: MARKET } } })).toEqual({ ok: true });
  });
});
