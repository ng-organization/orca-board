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

async function originsOf(dirs: SettingsDirs, field: string): Promise<Readonly<Record<string, unknown>>> {
  const view = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
  if (!view.ok) throw new Error(`expected settings, got ${JSON.stringify(view)}`);
  return Object.fromEntries(view.roles.flatMap((role) => role.settings.filter((item) => item.path.at(-1) === field && item.path.length === 3)
    .map((item) => [role.id, { value: item.value, ...item.origin }])));
}

it("用户自己起的键名在返回值和记录里照原样", async () => {
  const dirs = makeSettingsDirs();
  const path = ["ai_programs", "agy", "model_vendor_rules"];
  const result = await edit(dirs, { path, action: "set", value: { GPT: "openai", myVendor: "google" } });
  expect(result).toMatchObject({ ok: true, changes: [{ path, to: { GPT: "openai", myVendor: "google" } }] });
  expect(readFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), "utf8")).toContain('"GPT":"openai"');
});

describe("文件里写成驼峰的项", () => {
  it("看：来自本机覆盖文件，继承它的角色也说得对", async () => {
    const dirs = makeSettingsDirs(`${CAMEL_TIER}\n[roles.lead_copy]\nextends = "lead"\n`);
    expect(await originsOf(dirs, "min_model_tier")).toMatchObject({
      lead: { value: "light", layer: "override", inheritedFrom: null },
      lead_copy: { value: "light", layer: "override", inheritedFrom: "lead" },
    });
  });

  it("看：下划线写法写在后面、真正生效时，来源算它的", async () => {
    const parent = '[roles.scout]\nlayer = 2\ndisplay_name = "Scout"\nsummary = "Looks."\ninvocation = "cli"\nai_program = "agy"\nmodel = "gemini-4-neon-high"\ntool_policy = "read_only"\nminModelTier = "light"\n';
    const dirs = makeSettingsDirs(`${parent}\n[roles.scout_deep]\nextends = "scout"\nmin_model_tier = "medium"\n`);
    expect(await originsOf(dirs, "min_model_tier")).toMatchObject({
      scout: { value: "light", layer: "override", inheritedFrom: null },
      scout_deep: { value: "medium", layer: "override", inheritedFrom: null },
    });
  });

  it("设置同一项：驼峰那行一起换掉，新值真的生效", async () => {
    const dirs = makeSettingsDirs(CAMEL_TIER);
    const result = await edit(dirs, { path: LEAD_TIER, action: "set", value: "strong" });
    expect(result).toMatchObject({ code: "INVALID_SETTINGS" });
    expect(await edit(dirs, { path: ["roles", "lead"], action: "set", value: { minModelTier: "light", effort: "high", model: "claude-opus-5-5" } })).toMatchObject({ ok: true });
    expect(await edit(dirs, { path: LEAD_TIER, action: "set", value: "strong" })).toMatchObject({ ok: true, changes: [{ from: "light", to: "strong" }] });
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { min_model_tier: "strong", effort: "high", model: "claude-opus-5-5" } } });
    expect(findRole(await loadAsStartup(dirs), "lead").minModelTier).toBe("strong");
  });

  it("恢复同一项：驼峰那行删掉，值回到默认", async () => {
    const shipped = findRole(await loadAsStartup(makeSettingsDirs()), "lead").minModelTier;
    const dirs = makeSettingsDirs(CAMEL_TIER);
    expect(await edit(dirs, { path: LEAD_TIER, action: "reset" })).toMatchObject({ ok: true, changes: [{ from: "light", to: shipped }] });
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { effort: "high" } } });
  });

  it("[[roles]] 里、单张表里、表中间那一层写成驼峰，也一样换掉", async () => {
    const dirs = makeSettingsDirs('[limits]\nstallMinutes = 30\n\n[ai_programs.agy.modelVendorRules]\nmyVendor = "google"\n\n[[roles]]\nid = "lead"\nminModelTier = "light"\n');
    expect(await edit(dirs, { path: ["limits", "stall_minutes"], action: "set", value: 25 })).toMatchObject({ ok: true, changes: [{ from: 30, to: 25 }] });
    expect(await edit(dirs, { path: ["ai_programs", "agy", "model_vendor_rules", "gpt"], action: "set", value: "acme" })).toMatchObject({ ok: true, changes: [{ to: "acme" }] });
    expect(await edit(dirs, { path: LEAD_TIER, action: "reset" })).toMatchObject({ ok: true });
    expect(readOverrideDoc(dirs)).toEqual({
      limits: { stall_minutes: 25 }, ai_programs: { agy: { model_vendor_rules: { myVendor: "google", gpt: "acme" } } },
    });
  });

  it("设成的值跟驼峰那行一样：等于没改，什么都不写", async () => {
    const dirs = makeSettingsDirs(CAMEL_TIER);
    const before = snapshotFiles(dirs);
    expect(await edit(dirs, { path: LEAD_TIER, action: "set", value: "light" })).toMatchObject({ ok: true, changes: [] });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("只差大小写写法的两个项目名是两个项目，不当成同一项", async () => {
    const dirs = makeSettingsDirs('[projects."octo/myDemo"]\nmerge_method = "squash"\n');
    expect(await edit(dirs, { path: ["projects", "octo/my_demo", "merge_method"], action: "set", value: "merge" })).toMatchObject({ ok: true });
    expect(readOverrideDoc(dirs)).toEqual({ projects: { "octo/myDemo": { merge_method: "squash" }, "octo/my_demo": { merge_method: "merge" } } });
  });
});

describe("驼峰写法遇上继承：worker_complex 继承 worker", () => {
  const CHILD_POLICY = ["roles", "worker_complex", "tool_policy"];
  const CAMEL_CHILD = '[roles.worker_complex]\ntoolPolicy = "read_only"\n';
  const CAMEL_PARENT = '[roles.worker]\ntoolPolicy = "read_only"\n';
  const policyOf = async (dirs: SettingsDirs, id: string): Promise<string> => findRole(await loadAsStartup(dirs), id).toolPolicy;

  it("看：子角色自己写的驼峰，来源是本机覆盖文件的这个角色，不是父角色", async () => {
    expect(await originsOf(makeSettingsDirs(CAMEL_CHILD), "tool_policy")).toMatchObject({
      worker: { layer: "defaults", inheritedFrom: null },
      worker_complex: { value: "read_only", layer: "override", inheritedFrom: null },
    });
  });

  it("看：隔一代继承，来源是真正写着驼峰那行的角色", async () => {
    const grandchild = '\n[roles.night_worker]\nextends = "worker_complex"\n';
    expect(await originsOf(makeSettingsDirs(CAMEL_PARENT + grandchild), "tool_policy")).toMatchObject({
      worker_complex: { value: "read_only", layer: "override", inheritedFrom: "worker" },
      night_worker: { value: "read_only", layer: "override", inheritedFrom: "worker" },
    });
    expect(await originsOf(makeSettingsDirs(CAMEL_CHILD + grandchild), "tool_policy")).toMatchObject({
      worker: { layer: "defaults", inheritedFrom: null },
      night_worker: { value: "read_only", layer: "override", inheritedFrom: "worker_complex" },
    });
  });

  it("看：父角色写成驼峰时加载函数用父角色的，子角色自己那行不生效，来源照实说", async () => {
    const dirs = makeSettingsDirs(`${CAMEL_PARENT}\n[roles.worker_complex]\ntool_policy = "verifier"\n`);
    const { worker_complex: shown } = await originsOf(dirs, "tool_policy");
    expect(shown).toEqual({ value: await policyOf(dirs, "worker_complex"), layer: "override", inheritedFrom: "worker" });
  });

  it("设置：子角色的驼峰那行换掉，新值生效", async () => {
    const dirs = makeSettingsDirs(CAMEL_CHILD);
    expect(await edit(dirs, { path: CHILD_POLICY, action: "set", value: "verifier" })).toMatchObject({ ok: true, changes: [{ from: "read_only", to: "verifier" }] });
    expect(readOverrideDoc(dirs)).toEqual({ roles: { worker_complex: { tool_policy: "verifier" } } });
    expect(await policyOf(dirs, "worker_complex")).toBe("verifier");
  });

  it("恢复默认：子角色的驼峰那行删掉，回到继承来的值", async () => {
    const dirs = makeSettingsDirs(CAMEL_CHILD);
    const inherited = await policyOf(dirs, "worker");
    expect(await edit(dirs, { path: CHILD_POLICY, action: "reset" })).toMatchObject({ ok: true, changes: [{ from: "read_only", to: inherited }] });
    expect(readOverrideDoc(dirs)).toEqual({});
  });

  it.each([
    { name: "子角色没写过", child: "", from: "read_only" },
    { name: "子角色写着没生效的同一个值", child: '\n[roles.worker_complex]\ntool_policy = "verifier"\n', from: "read_only" },
  ])("设置：父角色写成驼峰，$name，子角色的新值也真的生效，父角色的值不变", async ({ child, from }) => {
    const dirs = makeSettingsDirs(`${CAMEL_PARENT}${child}`);
    expect(await edit(dirs, { path: CHILD_POLICY, action: "set", value: "verifier" })).toMatchObject({ ok: true, changes: [{ from, to: "verifier" }] });
    expect([await policyOf(dirs, "worker"), await policyOf(dirs, "worker_complex")]).toEqual(["read_only", "verifier"]);
  });

  it("备选里的项也一样：父角色备选写成驼峰，子角色设的值照样生效", async () => {
    const dirs = makeSettingsDirs('[roles.worker.fallbacks.spare]\norder = 9\nmodel = "claude-opus-5-5"\naiProgram = "claude_code"\n');
    const path = ["roles", "worker_complex", "fallbacks", "spare", "ai_program"];
    expect(await edit(dirs, { path, action: "set", value: "agy" })).toMatchObject({ ok: true, changes: [{ from: "claude_code", to: "agy" }] });
    const spareOf = async (id: string): Promise<string | undefined> =>
      findRole(await loadAsStartup(dirs), id).fallbacks?.find((fallback) => fallback.id === "spare")?.aiProgram;
    expect([await spareOf("worker"), await spareOf("worker_complex")]).toEqual(["claude_code", "agy"]);
  });
});
