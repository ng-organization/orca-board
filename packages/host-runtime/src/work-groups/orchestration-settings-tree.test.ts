// 键名的写法：用户自己起的键名照原样；启动时也认的驼峰写法，看和改都不能弄错。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findRole, loadAsStartup, makeSettingsDirs, readOverrideDoc, removeSettingsDirs, snapshotFiles, type SettingsDirs,
} from "./orchestration-settings-test-fixture.ts";
import {
  editOrchestrationSettings, readOrchestrationSettings, type OrchestrationSettingChange, type OrchestrationSettingsEditResult,
} from "./orchestration-settings.ts";

const LEAD_TIER = ["roles", "lead", "min_model_tier"];
const CAMEL_TIER = '[roles.lead]\nminModelTier = "light"\neffort = "high"\n';

afterEach(removeSettingsDirs);

const edit = (dirs: SettingsDirs, change: OrchestrationSettingChange): Promise<OrchestrationSettingsEditResult> =>
  editOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, actor: "liaison", changes: [change] });

it("用户自己起的键名在返回值和记录里照原样", async () => {
  const dirs = makeSettingsDirs();
  const path = ["ai_programs", "agy", "model_vendor_rules"];
  const result = await edit(dirs, { path, action: "set", value: { GPT: "openai", myVendor: "google" } });
  expect(result).toMatchObject({ ok: true, changes: [{ path, to: { GPT: "openai", myVendor: "google" } }] });
  expect(readFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), "utf8")).toContain('"GPT":"openai"');
});

it("只差大小写写法的两个项目名是两个项目，不当成同一项", async () => {
  const dirs = makeSettingsDirs('[projects."octo/myDemo"]\nmerge_method = "squash"\n');
  expect(await edit(dirs, { path: ["projects", "octo/my_demo", "merge_method"], action: "set", value: "merge" })).toMatchObject({ ok: true });
  expect(readOverrideDoc(dirs)).toEqual({ projects: { "octo/myDemo": { merge_method: "squash" }, "octo/my_demo": { merge_method: "merge" } } });
});

describe("文件里写成驼峰的项", () => {
  it("看：值跟启动时一致", async () => {
    const dirs = makeSettingsDirs(CAMEL_TIER);
    const view = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
    const lead = view.ok ? view.roles.find((role) => role.id === "lead") : undefined;
    expect(lead?.settings.find((item) => item.path.at(-1) === "min_model_tier")?.value).toBe("light");
    expect(findRole(await loadAsStartup(dirs), "lead").minModelTier).toBe("light");
  });

  it.each([
    { name: "角色的项", text: CAMEL_TIER, issues: [{ path: "roles.lead.minModelTier", line: 2, from: "minModelTier", to: "min_model_tier" }] },
    {
      name: "[[roles]] 里第二个角色的项", text: '[[roles]]\nid = "worker"\neffort = "high"\n\n[[roles]]\nid = "lead"\nminModelTier = "light"\n',
      issues: [{ path: "roles.lead.minModelTier", line: 7, from: "minModelTier", to: "min_model_tier" }],
    },
    {
      name: "备选和它的条件里的项", text: '[roles.worker.fallbacks.spare]\norder = 9\naiProgram = "claude_code"\n\n[roles.worker.fallbacks.spare.when]\nsomeCase = true\n',
      issues: [
        { path: "roles.worker.fallbacks.spare.aiProgram", line: 3, from: "aiProgram", to: "ai_program" },
        { path: "roles.worker.fallbacks.spare.when.someCase", line: 6, from: "someCase", to: "some_case" },
      ],
    },
    {
      name: "别的段里直接的项和子表", text: '[limits]\nstallMinutes = 30\n\n[ai_programs.agy.modelVendorRules]\nmyVendor = "google"\n',
      issues: [
        { path: "limits.stallMinutes", line: 2, from: "stallMinutes", to: "stall_minutes" },
        { path: "ai_programs.agy.modelVendorRules", line: 4, from: "modelVendorRules", to: "model_vendor_rules" },
      ],
    },
    {
      name: "账号绑定里的项", text: '[[account_bindings]]\naccountAlias = "acct-a"\n',
      issues: [{ path: "account_bindings.0.accountAlias", line: 2, from: "accountAlias", to: "account_alias" }],
    },
  ])("改：$name，退回并说清哪一行改成什么，文件不动", async ({ text, issues }) => {
    const dirs = makeSettingsDirs(text);
    const before = snapshotFiles(dirs);
    const result = await edit(dirs, { path: ["roles", "lead", "effort"], action: "set", value: "low" });
    expect(result).toEqual({
      ok: false, code: "OVERRIDE_FILE_INVALID",
      issues: issues.map(({ path, line, from, to }) => ({
        path, line, message: `"${from}" must be written as "${to}"`, hint: `Rename ${from} to ${to}, then try again.`,
      })),
    });
    expect(snapshotFiles(dirs)).toEqual(before);
  });
});

describe("驼峰写法的边角", () => {
  it("改：两种写法都写了，提示只留一种", async () => {
    const dirs = makeSettingsDirs(`${CAMEL_TIER}min_model_tier = "medium"\n`);
    expect(await edit(dirs, { path: LEAD_TIER, action: "reset" })).toMatchObject({
      code: "OVERRIDE_FILE_INVALID", issues: [{ line: 2, hint: "Both spellings are there: keep one value, written as min_model_tier, and delete minModelTier." }],
    });
  });

  it("用户自己起的键名带大写不拦", async () => {
    const dirs = makeSettingsDirs('[ai_programs.agy.model_vendor_rules]\nGPT = "openai"\nmyVendor = "google"\n');
    expect(await edit(dirs, { path: ["limits", "stall_minutes"], action: "set", value: 25 })).toMatchObject({ ok: true });
  });

  it.each([
    { path: ["roles", "lead", "minModelTier"], value: "light" },
    { path: ["roles", "lead"], value: { minModelTier: "light" } },
  ])("要设的项写成驼峰，也退回，不写进文件：$path", async ({ path, value }) => {
    const dirs = makeSettingsDirs();
    const before = snapshotFiles(dirs);
    expect(await edit(dirs, { path, action: "set", value })).toMatchObject({
      code: "INVALID_SETTINGS", itemIssues: [{ path, message: '"minModelTier" must be written as "min_model_tier"' }],
    });
    expect(snapshotFiles(dirs)).toEqual(before);
  });
});

describe("改 lead 的一项，其他角色加载出来的值全都不变", () => {
  const othersOf = async (dirs: SettingsDirs): Promise<readonly unknown[]> =>
    (await loadAsStartup(dirs)).roles.filter((role) => role.id !== "lead");

  it.each([
    { name: "文件是空的", text: "", isRefused: false },
    { name: "父角色、子角色各有自己的值", text: '[roles.worker]\nmin_model_tier = "light"\n\n[roles.worker_complex]\ntool_policy = "read_only"\n', isRefused: false },
    { name: "父角色写成驼峰，退回", text: '[roles.worker]\nminModelTier = "light"\n', isRefused: true },
  ])("$name", async ({ text, isRefused }) => {
    const dirs = makeSettingsDirs(text);
    const before = await othersOf(dirs);
    const result = await edit(dirs, { path: LEAD_TIER, action: "set", value: "light" });
    expect(await othersOf(dirs)).toEqual(before);
    expect(result).toMatchObject(isRefused ? { code: "OVERRIDE_FILE_INVALID" } : { ok: true, changes: [{ path: LEAD_TIER, to: "light" }] });
  });
});

// 两种写法都认，加载时赢的是展开后那一行里排在后面的那个；来源要指向它。
describe("看：驼峰写法遇上继承时的来源", () => {
  const SCOUT = '[roles.scout]\nlayer = 2\ndisplay_name = "Scout"\nsummary = "Looks."\ninvocation = "cli"\nai_program = "agy"\nmodel = "gemini-4-neon-high"\ntool_policy = "read_only"\n';
  const own = (value: string) => ({ value, origin: { layer: "override", inheritedFrom: null } });
  const from = (value: string, parent: string) => ({ value, origin: { layer: "override", inheritedFrom: parent } });

  it.each([
    {
      name: "父角色只写驼峰、子角色写下划线，子角色的在后面",
      text: `${SCOUT}minModelTier = "light"\n\n[roles.scout_deep]\nextends = "scout"\nmin_model_tier = "medium"\n`,
      field: ["min_model_tier"], expected: { scout: own("light"), scout_deep: own("medium") },
    },
    {
      name: "父角色写下划线、子角色写驼峰",
      text: `${SCOUT}min_model_tier = "medium"\n\n[roles.scout_deep]\nextends = "scout"\nminModelTier = "light"\n`,
      field: ["min_model_tier"], expected: { scout: own("medium"), scout_deep: own("light") },
    },
    {
      name: "父角色写驼峰盖住默认表、子角色的下划线不生效，隔一代也一样",
      text: '[roles.worker]\ntoolPolicy = "read_only"\n\n[roles.worker_complex]\ntool_policy = "verifier"\n\n[roles.night]\nextends = "worker_complex"\n',
      field: ["tool_policy"], expected: { worker: own("read_only"), worker_complex: from("read_only", "worker"), night: from("read_only", "worker") },
    },
    {
      name: "默认表里有的项两种写法都写",
      text: '[roles.lead]\ndisplayName = "驼峰"\ndisplay_name = "下划线"\n',
      field: ["display_name"], expected: { lead: own("驼峰") },
    },
    {
      name: "备选里的项",
      text: '[roles.worker.fallbacks.spare]\norder = 9\nmodel = "claude-opus-5-5"\naiProgram = "claude_code"\n',
      field: ["fallbacks", "spare", "ai_program"], expected: { worker: own("claude_code"), worker_complex: from("claude_code", "worker") },
    },
  ])("$name", async ({ text, field, expected }) => {
    const dirs = makeSettingsDirs(text);
    const view = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
    const shown = Object.keys(expected).map((id) => {
      const settings = view.ok ? view.roles.find((role) => role.id === id)?.settings : undefined;
      const item = settings?.find((setting) => setting.path.join(".") === ["roles", id, ...field].join("."));
      return [id, { value: item?.value, origin: item?.origin }];
    });
    expect(Object.fromEntries(shown)).toEqual(expected);
  });
});
