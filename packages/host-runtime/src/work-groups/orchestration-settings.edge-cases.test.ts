// 验收测试没管到的几处：分批才报出来的旧错、被杀留下的半份东西、写不成 TOML 的值、记录里的私密内容。
import { appendFileSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadAsStartup, makeSettingsDirs, readOverrideDoc, removeSettingsDirs, snapshotFiles, type SettingsDirs,
} from "./orchestration-settings-test-fixture.ts";
import {
  editOrchestrationSettings,
  readOrchestrationSettings,
  type EditOrchestrationSettingsOptions,
  type OrchestrationSettingChange,
  type OrchestrationSettingsEditResult,
} from "./orchestration-settings.ts";

const LOCK_FILE = ".orchestration.toml.lock";
const STALL_MINUTES = ["limits", "stall_minutes"];
const LEAD_EFFORT = ["roles", "lead", "effort"];
const SET_STALL: OrchestrationSettingChange = { path: STALL_MINUTES, action: "set", value: 25 };

afterEach(removeSettingsDirs);

function edit(
  dirs: SettingsDirs, changes: readonly OrchestrationSettingChange[], extra: Partial<EditOrchestrationSettingsOptions> = {},
): Promise<OrchestrationSettingsEditResult> {
  return editOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, actor: "liaison", changes, ...extra });
}

const historyText = (dirs: SettingsDirs): string => readFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), "utf8");

describe("原文件里的错", () => {
  it("改对一处以后才报出来的另一处旧错，也给原文件里的行号", async () => {
    const dirs = makeSettingsDirs('[limits]\nstall_minutes = "x"\n\n# 说明\n[[roles]]\nid = "lead"\nmin_model_tier = "medium"\nmodel = "made-up-model-9"\n');
    const before = snapshotFiles(dirs);
    const first = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
    expect(first).toMatchObject({ issues: [{ path: "limits.stall_minutes", line: 2 }] });
    expect(await edit(dirs, [SET_STALL])).toMatchObject({ code: "OVERRIDE_FILE_INVALID", issues: [{ path: "roles.lead.model", line: 8 }] });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("带点的项目名在分批报错时也能找回原文件里的行号", async () => {
    const dirs = makeSettingsDirs([
      "[limits]",
      'stall_minutes = "x"',
      "",
      '[projects."a.b"]',
      'generated_files = [{ path = "../bad", command = "gen" }]',
      "",
    ].join("\n"));
    const before = snapshotFiles(dirs);
    expect(await edit(dirs, [SET_STALL])).toMatchObject({
      code: "OVERRIDE_FILE_INVALID",
      issues: [{ path: "projects.a.b.generated_files.0.path", line: 5 }],
    });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it.each([
    { name: "默认表", text: '[roles.dispatcher]\nmodel = "claude-opus-4-8"\n\n[model_tiers]\nstrong = ["gemini-4-carbon-"]\n', env: {}, path: "roles.verifier.model" },
    { name: "环境变量", text: '[roles.lead]\nmin_model_tier = "medium"\n', env: { ORCA_ROLE_LEAD_MODEL: "made-up-model-9" }, path: "roles.lead.model" },
  ])("错的值写在 $name 里时不给行号：那不是覆盖文件的行", async ({ text, env, path }) => {
    const dirs = makeSettingsDirs(text);
    const result = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, env });
    const issues = result.ok ? [] : result.issues;
    expect(issues.filter((issue) => issue.path === path)).toMatchObject([{ line: null }]);
  });

  it("覆盖文件的位置上是个目录：说明读不了，不带路径", async () => {
    const dirs = makeSettingsDirs();
    mkdirSync(dirs.overrideFile, { recursive: true });
    for (const result of [await edit(dirs, [SET_STALL]), await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir })]) {
      expect(result).toMatchObject({ code: "OVERRIDE_FILE_INVALID", issues: [{ line: null }] });
      expect(JSON.stringify(result)).not.toContain(dirs.rootName);
    }
  });
});

describe("改动本身", () => {
  it.each([
    { name: "null", path: STALL_MINUTES, value: null },
    { name: "带 null 的数组", path: ["roles", "worker", "account_alias"], value: ["acct-a", null] },
    { name: "没指明是哪一项", path: [], value: {} },
  ])("写不成 TOML 的值退回，不当成没改：$name", async ({ path, value }) => {
    const dirs = makeSettingsDirs("[limits]\nstall_minutes = 30\n");
    const before = snapshotFiles(dirs);
    expect(await edit(dirs, [{ path, action: "set", value }])).toMatchObject({ code: "INVALID_SETTINGS", itemIssues: [{ path }] });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("文件里写着跟默认一样的值，恢复默认时照样删掉那一行", async () => {
    const shipped = (await loadAsStartup(makeSettingsDirs())).limits.stallMinutes;
    const dirs = makeSettingsDirs(`[limits]\nstall_minutes = ${String(shipped)}\n`);
    const result = await edit(dirs, [{ path: STALL_MINUTES, action: "reset" }]);
    expect(result).toMatchObject({ ok: true, changes: [{ path: STALL_MINUTES, from: shipped, to: shipped }] });
    expect(readOverrideDoc(dirs)).toEqual({});
  });

  it("环境变量盖着的项也能改：记的是文件里的值，不是环境变量的", async () => {
    const dirs = makeSettingsDirs('[roles.lead]\nmodel = "claude-opus-4-8"\n');
    const change: OrchestrationSettingChange = { path: ["roles", "lead", "model"], action: "set", value: "gemini-4-carbon-high" };
    const result = await edit(dirs, [change], { env: { ORCA_ROLE_LEAD_MODEL: "gemini-4-carbon-high" } });
    expect(result).toMatchObject({ ok: true, changes: [{ from: "claude-opus-4-8", to: "gemini-4-carbon-high" }] });
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { model: "gemini-4-carbon-high" } } });
  });

  it("改账号绑定和带路径的项：返回值和记录里都没有账号、路径、参数，文件里照写", async () => {
    const dirs = makeSettingsDirs();
    const binding = { machine_id: "m1", account_alias: "acct-a", adapter: "custom", account_ref: "someone@example.com", command: "/opt/example/swap", extra_args: ["placeholder-token"] };
    const result = await edit(dirs, [
      { path: ["account_bindings"], action: "set", value: [binding] },
      { path: ["ai_programs", "agy", "model_check_command"], action: "set", value: ["/opt/example/agy", "--home=/opt/example/home", "models"] },
    ]);
    expect(result).toMatchObject({ ok: true, changes: [{ to: "[hidden]" }, { to: ["[hidden]", "[hidden]", "models"] }] });
    for (const secret of ["someone@", "/opt/example", "placeholder-token"]) expect(JSON.stringify(result) + historyText(dirs)).not.toContain(secret);
    expect(readOverrideDoc(dirs)).toMatchObject({ account_bindings: [binding] });
  });
});

describe("值和键名里的私密内容不出去", () => {
  // 拼出来的假密钥：写成整串会被防泄露扫描拦下。
  const FAKE_KEY = ["sk", "notarealkey0123456789"].join("-");
  const EMAIL = "someone@example.com";
  const VENDOR_RULES = ["ai_programs", "agy", "model_vendor_rules"];

  it("ai_programs 的命令里写了密钥：返回值和记录里都没有，配置文件里照写，别的参数照常显示", async () => {
    const dirs = makeSettingsDirs();
    const path = ["ai_programs", "agy", "model_check_command"];
    const value = ["agy", `--api-key=${FAKE_KEY}`, "models"];
    const result = await edit(dirs, [{ path, action: "set", value }]);
    expect(result).toMatchObject({ ok: true, changes: [{ path, to: ["agy", "[hidden]", "models"] }] });
    expect(JSON.stringify(result) + historyText(dirs)).not.toContain(FAKE_KEY);
    expect(readOverrideDoc(dirs)).toEqual({ ai_programs: { agy: { model_check_command: value } } });
  });

  it.each([
    { name: "值里的键名", path: VENDOR_RULES, value: { [EMAIL]: "google" }, shown: { path: VENDOR_RULES, to: { "[hidden]": "google" } } },
    { name: "path 里的段", path: [...VENDOR_RULES, EMAIL], value: "google", shown: { path: [...VENDOR_RULES, "[hidden]"], to: "google" } },
  ])("$name 是邮箱：返回值和记录里都没有，配置文件里照写", async ({ path, value, shown }) => {
    const dirs = makeSettingsDirs();
    const result = await edit(dirs, [{ path, action: "set", value }]);
    expect(result).toMatchObject({ ok: true, changes: [shown] });
    expect(JSON.stringify(result) + historyText(dirs)).not.toContain(EMAIL);
    expect(readOverrideDoc(dirs)).toEqual({ ai_programs: { agy: { model_vendor_rules: { [EMAIL]: "google" } } } });
  });

  it.each([EMAIL, FAKE_KEY])("不认识的项名本身是私密内容：改和看的报错里，path、message、hint 都不带", async (key) => {
    const dirs = makeSettingsDirs();
    const refused = await edit(dirs, [{ path: ["roles", "lead", key], action: "set", value: "x" }]);
    expect(refused).toMatchObject({ code: "INVALID_SETTINGS", itemIssues: [{ path: ["roles", "lead", "[hidden]"] }], otherIssues: [] });
    const broken = makeSettingsDirs(`[roles.lead]\n"${key}" = "x"\n`);
    const seen = await readOrchestrationSettings({ configDir: broken.configDir, stateDir: broken.stateDir });
    expect(seen).toMatchObject({ code: "OVERRIDE_FILE_INVALID", issues: [{ line: 2 }] });
    expect(JSON.stringify([refused, seen])).not.toContain(key);
  });
});

describe("被杀的进程留下的东西", () => {
  it("锁文件刚建好、还没写进内容就被杀：过了时限就接管", async () => {
    const dirs = makeSettingsDirs("");
    const lock = join(dirs.configDir, LOCK_FILE);
    writeFileSync(lock, "");
    utimesSync(lock, new Date(0), new Date(0));
    expect(await edit(dirs, [SET_STALL], { waitForLock: () => Promise.reject(new Error("不该等")) })).toMatchObject({ ok: true });
  });

  it("锁一直被活着的进程拿着：等到上限就退回，不抢", async () => {
    const dirs = makeSettingsDirs("");
    const lock = join(dirs.configDir, LOCK_FILE);
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, startedAt: "", lockId: "other" })}\n`);
    let waits = 0;
    const waitForLock = (): Promise<void> => {
      waits += 1;
      return Promise.resolve();
    };
    expect(await edit(dirs, [SET_STALL], { waitForLock })).toEqual({ ok: false, code: "LOCK_BUSY" });
    expect(waits).toBeGreaterThan(1);
    expect(readFileSync(lock, "utf8")).toContain("other");
  });

  it("留下的临时文件下次改时清掉；半行记录不会跟下一条粘在一起", async () => {
    const dirs = makeSettingsDirs("");
    writeFileSync(join(dirs.configDir, ".orchestration.toml.edit-0000.tmp"), "[lim");
    mkdirSync(dirs.stateDir);
    appendFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), '{"at":"20');
    expect(await edit(dirs, [SET_STALL, { path: LEAD_EFFORT, action: "set", value: "max" }])).toMatchObject({ ok: true });
    expect(readdirSync(dirs.configDir)).toEqual(["orchestration.toml"]);
    const lines = historyText(dirs).trimEnd().split("\n");
    expect(lines).toEqual(['{"at":"20', expect.stringContaining('"stall_minutes"')]);
  });
});

it("看：按别的项算出来的值不列，角色和备选都一样", async () => {
  const dirs = makeSettingsDirs('[roles.worker.fallbacks.spare]\norder = 9\nmodel = "claude-opus-5-5"\nai_program = "claude_code"\n');
  const view = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
  const paths = view.ok ? view.roles.flatMap((role) => role.settings.map((item) => item.path)) : [];
  expect(paths).toContainEqual(["roles", "worker", "fallbacks", "spare", "model"]);
  expect(paths.filter((path) => ["model_tier", "root_role_id"].includes(path.at(-1) ?? ""))).toEqual([]);
});
