// 看和改编排设置的公共函数：验收测试。约定写在这里，工人照做；测试文件和夹具不改。
//
// 模块 packages/host-runtime/src/work-groups/orchestration-settings.ts，两个函数，都从包入口 index.ts 导出：
//
//   readOrchestrationSettings(options): Promise<OrchestrationSettingsReadResult>
//   editOrchestrationSettings(options & { changes, actor, expectedVersion?, now?, fileActions?, waitForLock? })
//     : Promise<OrchestrationSettingsEditResult>
//
// options：configDir（覆盖文件是里面的 orchestration.toml）、stateDir，另有 defaultsToml、defaultsSource、localCoreId、env，
//   原样交给 loadOrchestrationConfig。两个目录都可以还不存在。
//
// 「项」用 TOML 键路径指：path 是字符串数组，如 ["roles", "lead", "model"]、["limits", "stall_minutes"]、
//   ["roles", "worker", "fallbacks", "<备选名>", "model"]。角色名、项目名里可以有点和斜杠，所以不拼成一个字符串。
//
// 看，成功：{ ok: true, version, roles, choices }
//   version：加载函数给的版本号。
//   roles[]：{ id, minModelTier（没写是 null）, settings[] }，settings[] 是 { path, value, defaultValue, origin }。
//     列出加载出来的角色带着的每一项（备选逐项列）；id、rootRoleId、extends 和按模型算出来的 modelTier
//     （角色和备选都有）不是能单独改的值，不列。
//     value、defaultValue 用 TOML 的写法，键名带下划线。defaultValue 是「没有本机覆盖文件时」的值，那时没有这一项就是 null。
//     origin：{ layer: "defaults" | "override" | "env", inheritedFrom }；inheritedFrom 是真正写着这一项的角色，不是继承来的为 null。
//     哪里都没写、由程序补上的值算 "defaults"。"env" 只在 ORCA_ROLE_* 真的生效时出现（起角色时现在就认它）。
//   choices：aiPrograms 是程序名；models 是默认表和现在的配置里，各角色主配置和备选用到的全部模型，不重复；
//     accounts[] 是 { alias, aiPrograms }，含绑定表里的和角色用到的。能配哪些程序用 isAccountBindingCompatibleWithProgram 判断，
//     多台机器上各有绑定时，有一条对得上就算；一条绑定都没有的账号起角色时会被拒，所以是空数组。
//
// 改，changes[]：{ path, action: "set", value } 或 { path, action: "reset" }。actor 是谁改的，now 返回当前时间（Date）。
//   成功：{ ok: true, version, changes, backupFile, backupPathLocalOnly }
//     changes[] 是 { path, from, to }，都是真正生效的值，没有就是 null。一项都没变时 changes 为空，不写文件、不留备份和记录。
//     backupFile 只是文件名；backupPathLocalOnly 是完整路径，只给本机命令用，不许传给网页。原来没有覆盖文件时两个都是 null。
//   退回：{ ok: false, code, ... }
//     "VERSION_CONFLICT"：currentVersion。
//     "INVALID_SETTINGS"：itemIssues[]（{ path, message, hint }，path 是这次改的那一项）和 otherIssues[]（path 是加载函数给的原文），
//       不给行号：要写的内容没落盘，行号对不上任何文件。
//     "OVERRIDE_FILE_INVALID"：issues[]（{ path, line, message, hint }），行号是磁盘上那份原文件的。看的时候也是这个形状。
//       改的时候，原文件本来就过不了检查，分两种：语法写坏了，一律退回；语法没坏、只是有启动时不认的值，先在内存里改好再检查，
//       整份能过就照常写（改前那份、记录都照留，changes 的 from 是文件里原来写着的那个值），还过不了就退回，issues 只列剩下的那几处。
//       这时原文件算不出版本号：带了 expectedVersion 的也退回这个 code，不放行，因为文件跟看的时候已经不一样了。
//     "WRITE_FAILED"：step（"backup" | "write" | "verify" | "rename" | "record"）和 errorCode（如 "ENOSPC"，没有就是 null）。
//     "LOCK_BUSY"：等锁等到上限。
//   加载函数的 source 是绝对路径，TOML 语法报错会带出文件里的邻近几行，文件系统的报错带路径：都不能原样放进返回值。
//
// 一项设成的值，如果不写进文件时本来就是它，就不写（原来写着的删掉）。否则要写，哪怕它等于 defaultValue：
//   父角色在本机改过时，子角色想用回默认值，只能写出来。
//
// 磁盘上的东西：
//   <stateDir>/orchestration-backups/   改前那份，每次成功的改动一份，内容逐字节相同，文件名不重
//   <stateDir>/orchestration-history.jsonl   每次成功的改动一行：{ at, actor, changes, backupFile }，changes 同返回值
//   锁和临时文件放 configDir（跟覆盖文件在一起，换名才是一步），用完就删。锁用 files/exclusive-pid-lock.ts 现成的那套，
//   持有者已经不在就接管。
//
// fileActions 可以只给一部分，没给的用真的：
//   writeFile(path, text)、readFile(path)、rename(from, to)、appendFile(path, text)，都返回 Promise。
//   改前那份和临时文件走 writeFile；临时文件写完用 readFile 读回来，跟要写的逐字比；换名走 rename；记录走 appendFile。
//   哪一步失败都要回到改之前的样子：原文件逐字节不变，不留临时文件、改前那份和半行记录。记录是换名以后写的，写不成就把原文件换回去。
// waitForLock()：每次发现锁被别人拿着就等它一次，再去抢。不给时自己隔一会儿试一次，有上限。
import { readFileSync } from "node:fs";
import { resolveRoleCandidates } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
} from "../config/orchestration-config.ts";
import { loadAsStartup, makeSettingsDirs, removeSettingsDirs, type SettingsDirs } from "./orchestration-settings-test-fixture.ts";
import {
  readOrchestrationSettings,
  type OrchestrationSettingsOptions,
  type OrchestrationSettingsReadResult,
} from "./orchestration-settings.ts";

type SettingsView = Extract<OrchestrationSettingsReadResult, { readonly ok: true }>;
type Setting = SettingsView["roles"][number]["settings"][number];

// scout 整个写在覆盖文件里，scout_deep 继承它，scout_deeper 再继承 scout_deep 并换了 AI 程序（所以不带上父角色的账号）。
const OVERRIDE = `
[roles.lead]
effort = "high"

[roles.worker]
account_alias = ["acct-agy", "acct-mixed"]

[roles.scout]
layer = 2
display_name = "Scout"
summary = "Looks around."
invocation = "cli"
ai_program = "agy"
model = "gemini-4-neon-high"
min_model_tier = "medium"
account_alias = "acct-unbound"
tool_policy = "read_only"

[roles.scout.fallbacks.second]
order = 1
when = { peer_vendor_is = { role = "worker", vendor = "anthropic" } }
model = "gemini-4-carbon-high"

[roles.scout_deep]
extends = "scout"
display_name = "Scout (deep)"

[roles.scout_deep.fallbacks.second]
model = "claude-opus-5-5"

[roles.scout_deeper]
extends = "scout_deep"
ai_program = "claude_code"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-claude"
adapter = "cswap"
account_ref = "slot-a"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-agy"
adapter = "agy_swap"
account_ref = "slot-b"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-mixed"
adapter = "cswap"
account_ref = "slot-c"

[[account_bindings]]
machine_id = "dev-box"
account_alias = "acct-mixed"
adapter = "agy_swap"
account_ref = "slot-d"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-plain"
adapter = "default"
`;

const shippedToml = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");

afterEach(removeSettingsDirs);

async function readOk(dirs: SettingsDirs, options: Partial<OrchestrationSettingsOptions> = {}): Promise<SettingsView> {
  const result = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, ...options });
  if (!result.ok) throw new Error(`expected settings, got ${result.code}`);
  return result;
}

function settingOf(view: SettingsView, ...path: readonly string[]): Setting {
  const found = view.roles.flatMap((role) => role.settings).find((item) => item.path.join("\0") === path.join("\0"));
  if (found === undefined) throw new Error(`setting ${path.join(".")} not listed`);
  return found;
}

const snake = (key: string): string => key.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);

function toTomlShape(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [snake(key), toTomlShape(inner)]));
}

/** 加载函数给出的每个角色每一项，按约定的路径摊平：键是路径，值是 TOML 写法的值。 */
function flattenRoles(config: LoadedOrchestrationConfig): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const add = (prefix: readonly string[], row: object, skip: readonly string[]): void => {
    for (const [key, value] of Object.entries(row)) {
      if (!skip.includes(key) && value !== undefined) out[[...prefix, snake(key)].join(" > ")] = toTomlShape(value);
    }
  };
  for (const role of config.roles) {
    add(["roles", role.id], role, ["id", "rootRoleId", "modelTier", "fallbacks"]);
    for (const fallback of role.fallbacks ?? []) add(["roles", role.id, "fallbacks", fallback.id], fallback, ["id", "modelTier"]);
  }
  return out;
}

function flattenView(view: SettingsView, field: "value" | "defaultValue"): Readonly<Record<string, unknown>> {
  return Object.fromEntries(view.roles.flatMap((role) => role.settings).map((item) => [item.path.join(" > "), item[field]]));
}

const modelsOf = (config: LoadedOrchestrationConfig): readonly string[] =>
  config.roles.flatMap((role) => resolveRoleCandidates(role).map((candidate) => candidate.role.model));

describe("标准 1：看到的每一项，值和来源都跟真正起角色时用的一致", () => {
  it("标准 1：每个角色每一项的值跟启动时加载出来的一样，一项不多一项不少，版本号也一样", async () => {
    const dirs = makeSettingsDirs(OVERRIDE);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    expect(flattenView(view, "value")).toEqual(flattenRoles(started));
    expect(view.roles.map((role) => role.id)).toEqual(started.roles.map((role) => role.id));
    expect(view.version).toBe(started.version);
  });

  it("标准 1：默认值是没有本机覆盖文件时的值，那时没有的项是 null", async () => {
    const view = await readOk(makeSettingsDirs(OVERRIDE));
    const shipped = flattenRoles(await loadOrchestrationConfig());
    const defaults = flattenView(view, "defaultValue");
    expect(defaults).toEqual(Object.fromEntries(Object.keys(defaults).map((key) => [key, shipped[key] ?? null])));
    expect(settingOf(view, "roles", "lead", "effort")).toMatchObject({ value: "high", defaultValue: null });
  });

  it("标准 1：没有覆盖文件时，每一项都来自默认表，值就是默认值", async () => {
    const view = await readOk(makeSettingsDirs());
    expect(flattenView(view, "value")).toEqual(flattenRoles(await loadOrchestrationConfig()));
    expect(flattenView(view, "defaultValue")).toEqual(flattenView(view, "value"));
    expect(new Set(view.roles.flatMap((role) => role.settings).map((item) => item.origin.layer))).toEqual(new Set(["defaults"]));
  });
});

describe("标准 1：每一项来自哪一层", () => {
  it("标准 1：来源分得清默认表、本机覆盖文件和继承，继承写明真正写着这一项的角色", async () => {
    const view = await readOk(makeSettingsDirs(OVERRIDE));
    const originOf = (...path: readonly string[]): string => {
      const { layer, inheritedFrom } = settingOf(view, "roles", ...path).origin;
      return inheritedFrom === null ? layer : `${layer} < ${inheritedFrom}`;
    };
    expect({
      leadModel: originOf("lead", "model"),
      leadEffort: originOf("lead", "effort"),
      childPolicy: originOf("worker_complex", "tool_policy"),
      childAccounts: originOf("worker_complex", "account_alias"),
      ownModel: originOf("scout", "model"),
      filledIn: originOf("scout", "can_spawn_children"),
      deepName: originOf("scout_deep", "display_name"),
      deepModel: originOf("scout_deep", "model"),
      deeperModel: originOf("scout_deeper", "model"),
      deeperName: originOf("scout_deeper", "display_name"),
      fallbackModel: originOf("scout_deep", "fallbacks", "second", "model"),
      fallbackOrder: originOf("scout_deep", "fallbacks", "second", "order"),
    }).toEqual({
      leadModel: "defaults",
      leadEffort: "override",
      childPolicy: "defaults < worker",
      childAccounts: "override < worker",
      ownModel: "override",
      filledIn: "defaults",
      deepName: "override",
      deepModel: "override < scout",
      deeperModel: "override < scout",
      deeperName: "override < scout_deep",
      fallbackModel: "override",
      fallbackOrder: "override < scout",
    });
  });

  it("标准 1：起角色时认的环境变量也照实显示，不说成是默认表的", async () => {
    const env = { ORCA_ROLE_LEAD_MODEL: "claude-opus-5-5" };
    const view = await readOk(makeSettingsDirs(), { env });
    expect(settingOf(view, "roles", "lead", "model")).toMatchObject({ value: "claude-opus-5-5", origin: { layer: "env", inheritedFrom: null } });
    expect(view.version).toBe((await loadOrchestrationConfig({ env })).version);
  });

  it("标准 1：默认表里多一个角色，不改这里的函数也看得到", async () => {
    const defaultsToml = `${shippedToml}\n[roles.night_worker]\nextends = "worker"\ndisplay_name = "Night worker"\n`;
    const view = await readOk(makeSettingsDirs(), { defaultsToml });
    expect(settingOf(view, "roles", "night_worker", "display_name")).toEqual({
      path: ["roles", "night_worker", "display_name"], value: "Night worker", defaultValue: "Night worker",
      origin: { layer: "defaults", inheritedFrom: null },
    });
  });
});

describe("标准 1：驼峰写法的来源", () => {
  // 驼峰写法启动时也认、值真的生效，所以来源不能说成默认表。
  it.each([
    ["display_name", "min_model_tier"],
    ["displayName", "minModelTier"],
  ])("标准 1：覆盖文件里写成 %s、%s 的项，来源说是本机覆盖文件", async (displayName, minModelTier) => {
    const view = await readOk(makeSettingsDirs(`[roles.lead]\n${displayName} = "本机改的"\n\n[roles.worker]\n${minModelTier} = "light"\n`));
    const origin = { layer: "override", inheritedFrom: null };
    expect(settingOf(view, "roles", "lead", "display_name")).toMatchObject({ value: "本机改的", origin });
    expect(settingOf(view, "roles", "worker", "min_model_tier")).toMatchObject({ value: "light", origin });
  });

  it("标准 1：父角色用驼峰写法、子角色跟着变了的项，来源写明是从父角色来的", async () => {
    const dirs = makeSettingsDirs(`[roles.worker]\nminModelTier = "light"\n`);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    expect(started.roles.find((role) => role.id === "worker_complex")?.minModelTier).toBe("light");
    expect(settingOf(view, "roles", "worker_complex", "min_model_tier"))
      .toMatchObject({ value: "light", defaultValue: "medium", origin: { layer: "override", inheritedFrom: "worker" } });
  });
});

describe("标准 1：能选的东西", () => {
  it("标准 1：能选的 AI 程序、模型和各角色的最低档位，跟加载出来的一致", async () => {
    // 默认表里只有 night_worker 用 claude-haiku-4-5，本机又把它换掉了：默认的那个仍然要能选回去。
    const defaultsToml = `${shippedToml}\n[roles.night_worker]\nextends = "worker"\nmodel = "claude-haiku-4-5"\n`;
    const dirs = makeSettingsDirs(`${OVERRIDE}\n[roles.night_worker]\nmodel = "claude-opus-4-8"\n`);
    const view = await readOk(dirs, { defaultsToml });
    const started = await loadOrchestrationConfig({ defaultsToml, localOverridePath: dirs.overrideFile });
    const shipped = await loadOrchestrationConfig({ defaultsToml });
    expect(view.choices.models).toEqual(expect.arrayContaining(["claude-haiku-4-5", "claude-opus-4-8"]));
    expect([...view.choices.aiPrograms].sort()).toEqual(started.aiPrograms.map((program) => program.id).sort());
    expect([...view.choices.models].sort()).toEqual([...new Set([...modelsOf(shipped), ...modelsOf(started)])].sort());
    expect(Object.fromEntries(view.roles.map((role) => [role.id, role.minModelTier]))).toEqual(
      Object.fromEntries(started.roles.map((role) => [role.id, role.minModelTier ?? null])),
    );
  });

  it("标准 1：每个账号写明能配哪些 AI 程序，没绑定的一个都不能配", async () => {
    const dirs = makeSettingsDirs(OVERRIDE);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    const programsOn = (...adapters: readonly string[]): readonly string[] =>
      started.aiPrograms.filter((program) => adapters.includes(program.adapter)).map((program) => program.id).sort();
    expect(Object.fromEntries(view.choices.accounts.map((account) => [account.alias, [...account.aiPrograms].sort()]))).toEqual({
      "acct-claude": programsOn("builtin:claude_code"),
      "acct-agy": programsOn("builtin:agy"),
      "acct-mixed": programsOn("builtin:claude_code", "builtin:agy"),
      "acct-plain": started.aiPrograms.map((program) => program.id).sort(),
      "acct-unbound": [],
    });
    expect(view.choices.accounts).toHaveLength(5);
  });
});
