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
