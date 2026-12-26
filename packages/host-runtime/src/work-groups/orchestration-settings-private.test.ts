// 「看」返回的内容里没有私密内容，被遮的项带标记；正常的项一个都不误遮。
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ORCHESTRATION_DEFAULTS_TOML_PATH } from "../config/orchestration-config.ts";
import { makeSettingsDirs, removeSettingsDirs, type SettingsDirs } from "./orchestration-settings-test-fixture.ts";
import { readOrchestrationSettings, type OrchestrationSettingsOptions, type OrchestrationSettingsReadResult } from "./orchestration-settings.ts";

type SettingsView = Extract<OrchestrationSettingsReadResult, { readonly ok: true }>;

// 拼出来的假密钥：写成整串会被防泄露扫描拦下。
const FAKE_KEY = ["sk", "notarealkey0123456789"].join("-");
const EMAIL = "someone@example.com";
const LOCAL_PATH = "/opt/example/notes";

afterEach(removeSettingsDirs);

async function readOk(dirs: SettingsDirs, options: Partial<OrchestrationSettingsOptions> = {}): Promise<SettingsView> {
  const result = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, ...options });
  if (!result.ok) throw new Error(`expected settings, got ${JSON.stringify(result)}`);
  return result;
}

const settingsOf = (view: SettingsView): SettingsView["roles"][number]["settings"] => view.roles.flatMap((role) => role.settings);
const markedPaths = (view: SettingsView): readonly string[] =>
  settingsOf(view).filter((item) => "hasHiddenContent" in item).map((item) => item.path.join("."));

describe("看到的角色设置", () => {
  it.each([
    { name: "邮箱", secret: EMAIL, shown: "Ask [hidden] first." },
    { name: "本机路径", secret: LOCAL_PATH, shown: "[hidden]" },
    { name: "密钥", secret: FAKE_KEY, shown: "[hidden]" },
  ])("summary 里写了$name：看到的没有，这一项带标记，别的项不带", async ({ secret, shown }) => {
    const view = await readOk(makeSettingsDirs(`[roles.lead]\nsummary = "Ask ${secret} first."\neffort = "high"\n`));
    expect(settingsOf(view).find((item) => item.path.join(".") === "roles.lead.summary")).toMatchObject({ value: shown, hasHiddenContent: true });
    expect(markedPaths(view)).toEqual(["roles.lead.summary"]);
    expect(JSON.stringify(view)).not.toContain(secret);
  });

  it.each([
    "见/opt/acme/notes", "（/srv/data/x）", "`/opt/acme/x`", "先看;/opt/acme/x", "file:///opt/acme", "见~/work/x", "放在/Users/bob/My Documents/plan",
    "/My Documents/plan", "**/opt/acme/x**", "-I/opt/acme/include", "见C:\\work\\x", "\\\\server\\share", "说明见https://example.com/a，另见/opt/acme/x",
    "GET /api/v1/tasks", "请联系someone@example.com确认",
  ])("%s：遮全并带标记", async (text) => {
    const view = await readOk(makeSettingsDirs(`[roles.lead]\nsummary = ${JSON.stringify(text)}\n`));
    expect(markedPaths(view)).toEqual(["roles.lead.summary"]);
    const shown = settingsOf(view).find((item) => item.path.join(".") === "roles.lead.summary")?.value;
    expect(shown).not.toMatch(/acme|srv|work|bob|Documents|server|v1|someone/u);
  });

  it.each([
    "Use /review first.", "tool@1.2.3", "tool@1.2.34", "先跑 /review，再合", "docs/adr/0033 和 ./tools/x/y", "read / write / run", "https://example.com/a/b", "审查/验收",
  ])("%s：不算私密，照常显示", async (text) => {
    const view = await readOk(makeSettingsDirs(`[roles.lead]\nsummary = ${JSON.stringify(text)}\n`));
    expect(markedPaths(view)).toEqual([]);
    expect(settingsOf(view).find((item) => item.path.join(".") === "roles.lead.summary")?.value).toBe(text);
  });

  it("只有默认值里有私密内容时，也遮掉并带标记", async () => {
    const shipped = await readOk(makeSettingsDirs());
    const summary = settingsOf(shipped).find((item) => item.path.join(".") === "roles.lead.summary")?.value;
    const defaultsToml = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8").replace(String(summary), `Ask ${EMAIL}.`);
    const view = await readOk(makeSettingsDirs('[roles.lead]\nsummary = "Plain."\n'), { defaultsToml });
    expect(settingsOf(view).find((item) => item.path.join(".") === "roles.lead.summary")).toMatchObject({ value: "Plain.", hasHiddenContent: true });
    expect(JSON.stringify(view)).not.toContain(EMAIL);
  });

  it("仓库自带的默认表整份看一遍，没有一项被遮", async () => {
    const view = await readOk(makeSettingsDirs());
    expect(settingsOf(view).length).toBeGreaterThan(0);
    expect(markedPaths(view)).toEqual([]);
    expect(JSON.stringify(view)).not.toContain("[hidden]");
  });
});

it("能选的模型、程序、账号里，带私密内容的不列出来：遮了也没法选", async () => {
  const view = await readOk(makeSettingsDirs([
    "[roles.scout]", "layer = 2", 'display_name = "Scout"', 'summary = "Looks around."', 'invocation = "cli"',
    'ai_program = "agy"', `model = "${EMAIL}"`, 'tool_policy = "read_only"', `account_alias = ["acct-a", "${FAKE_KEY}"]`, "",
    `[ai_programs.${FAKE_KEY}]`, 'mode = "cli"', 'adapter = "builtin:agy"', 'model_vendor_rules = { gemini = "google" }', "",
  ].join("\n")));
  expect(view.choices.accounts.map((account) => account.alias)).toEqual(["acct-a"]);
  expect(view.choices.aiPrograms).toContain("agy");
  expect(view.choices.models).toContain("claude-opus-5-5");
  for (const secret of [EMAIL, FAKE_KEY, "[hidden]"]) expect(JSON.stringify(view.choices)).not.toContain(secret);
  expect(JSON.stringify(view)).not.toContain(FAKE_KEY);
});
