// 改编排设置：标准 2、3、4、6、7、8。接口约定见 orchestration-settings.test.ts 开头。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { parseJson, resolveModelTier } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadOrchestrationConfig } from "../config/orchestration-config.ts";
import {
  findRole, loadAsStartup, makeSettingsDirs, otherStrongModel, readOverrideDoc, removeSettingsDirs, snapshotFiles, withValue,
  type SettingsDirs,
} from "./orchestration-settings-test-fixture.ts";
import {
  editOrchestrationSettings,
  readOrchestrationSettings,
  type EditOrchestrationSettingsOptions,
  type OrchestrationSettingChange,
  type OrchestrationSettingsEditResult,
} from "./orchestration-settings.ts";

type EditOk = Extract<OrchestrationSettingsEditResult, { readonly ok: true }>;

const BACKUPS_DIR = "orchestration-backups";
const HISTORY_FILE = "orchestration-history.jsonl";
const HistoryLineSchema = z.strictObject({
  at: z.string(), actor: z.string(), backupFile: z.string().nullable(),
  changes: z.array(z.strictObject({ path: z.array(z.string()), from: z.unknown(), to: z.unknown() })),
});

const LEAD_MODEL = ["roles", "lead", "model"];
const LEAD_EFFORT = ["roles", "lead", "effort"];
const STALL_MINUTES = ["limits", "stall_minutes"];

const NOT_BLANK: unknown = expect.stringMatching(/\S/u);

const HANDWRITTEN = `# 手写说明：这周负责人多想一会儿
[roles.lead]
min_model_tier = "medium"
effort = "high" # 行尾注释

[roles.worker]
account_alias = [
  "acct-a", # 主号
  "acct-b",
]

[roles.scout]
layer = 2
display_name = "Scout \\"quoted\\" 侦察"
summary = '''
Looks around,
line by line.'''
invocation = "cli"
ai_program = "agy"
model = "gemini-4-neon-high"
tool_policy = "read_only"
fallbacks = { second = { order = 1, model = "gemini-4-carbon-high" } }

[projects."octo.org/demo.js"]
merge_method = "squash"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-a"
adapter = "agy_swap"
account_ref = "slot-a"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-b"
adapter = "agy_swap"
account_ref = "slot-b"
`;

afterEach(removeSettingsDirs);

const set = (path: readonly string[], value: unknown): OrchestrationSettingChange => ({ path, action: "set", value });
const reset = (path: readonly string[]): OrchestrationSettingChange => ({ path, action: "reset" });

function edit(
  dirs: SettingsDirs, changes: readonly OrchestrationSettingChange[], extra: Partial<EditOrchestrationSettingsOptions> = {},
): Promise<OrchestrationSettingsEditResult> {
  return editOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, actor: "liaison", changes, ...extra });
}

async function editOk(...args: Parameters<typeof edit>): Promise<EditOk> {
  const result = await edit(...args);
  if (!result.ok) throw new Error(`expected the edit to succeed, got ${JSON.stringify(result)}`);
  return result;
}

const backupsOf = (dirs: SettingsDirs): readonly string[] =>
  existsSync(join(dirs.stateDir, BACKUPS_DIR)) ? readdirSync(join(dirs.stateDir, BACKUPS_DIR)).sort() : [];

const historyOf = (dirs: SettingsDirs): readonly z.infer<typeof HistoryLineSchema>[] =>
  readFileSync(join(dirs.stateDir, HISTORY_FILE), "utf8").trimEnd().split("\n").map((line) => parseJson(line, HistoryLineSchema));

const shippedLead = async (): Promise<ReturnType<typeof findRole>> => findRole(await loadOrchestrationConfig(), "lead");

describe("标准 2：改一项", () => {
  it("标准 2：有多行数组和注释时，覆盖文件只多这一项，别的项不变，重新加载后生效", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const [docBefore, before] = [readOverrideDoc(dirs), await loadAsStartup(dirs)];
    const from = findRole(before, "lead").model;
    const to = otherStrongModel(from);
    const result = await editOk(dirs, [set(LEAD_MODEL, to)]);
    expect(readOverrideDoc(dirs)).toEqual(withValue(docBefore, LEAD_MODEL, to));
    const after = await loadAsStartup(dirs);
    // 版本号本来就该变；projectMergeMethodOrigins 带文件行号，重写以后行号会变。modelTier 是按模型算出来的，跟着新模型走。
    const modelTier = resolveModelTier(to, before.modelTiers);
    const ignored = { version: "", projectMergeMethodOrigins: {} };
    expect({ ...after, ...ignored }).toEqual({
      ...before, ...ignored, roles: before.roles.map((role) => (role.id === "lead" ? { ...role, model: to, modelTier } : role)),
    });
    expect(result.changes).toEqual([{ path: LEAD_MODEL, from, to }]);
    expect(result.version).toBe(after.version);
    expect(after.version).not.toBe(before.version);
  });

  it("标准 2：返回值说出改前那份在哪，里面跟改之前逐字节相同，注释都在", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const result = await editOk(dirs, [set(STALL_MINUTES, 25)]);
    expect(result.backupPathLocalOnly).toBe(join(dirs.stateDir, BACKUPS_DIR, result.backupFile ?? "missing"));
    expect(readFileSync(result.backupPathLocalOnly ?? "missing", "utf8")).toBe(HANDWRITTEN);
  });

  it("标准 2：角色用 [[roles]] 写法的文件也能改，改的是那个角色，别的不变", async () => {
    const dirs = makeSettingsDirs('[[roles]]\nid = "worker"\neffort = "low"\n\n[[roles]]\nid = "lead"\neffort = "high"\n');
    const before = await loadAsStartup(dirs);
    await editOk(dirs, [set(LEAD_EFFORT, "max")]);
    expect((await loadAsStartup(dirs)).roles).toEqual(before.roles.map((role) => (role.id === "lead" ? { ...role, effort: "max" } : role)));
  });

  it("标准 2：不是角色的项、名字里有点和斜杠的项，走同一个函数也能改", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const docBefore = readOverrideDoc(dirs);
    const mergeMethod = ["projects", "octo.org/demo.js", "merge_method"];
    await editOk(dirs, [set(STALL_MINUTES, 25), set(mergeMethod, "merge")]);
    expect(readOverrideDoc(dirs)).toEqual(withValue(withValue(docBefore, STALL_MINUTES, 25), mergeMethod, "merge"));
  });

  it("只写跟默认不同的项：设成跟默认一样，这一项就从覆盖文件里消失", async () => {
    const { model } = await shippedLead();
    const dirs = makeSettingsDirs(`[roles.lead]\nmodel = "${otherStrongModel(model)}"\neffort = "high"\n`);
    await editOk(dirs, [set(LEAD_MODEL, model)]);
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { effort: "high" } } });
    expect(findRole(await loadAsStartup(dirs), "lead").model).toBe(model);
  });

  it("只写跟默认不同的项：父角色在本机改过时，子角色设回默认值要真的生效", async () => {
    const shipped = findRole(await loadOrchestrationConfig(), "worker_complex").escalateQuestionsToParent;
    const dirs = makeSettingsDirs(`[roles.worker]\nescalate_questions_to_parent = ${String(!shipped)}\n`);
    await editOk(dirs, [set(["roles", "worker_complex", "escalate_questions_to_parent"], shipped)]);
    const after = await loadAsStartup(dirs);
    expect(findRole(after, "worker_complex").escalateQuestionsToParent).toBe(shipped);
    expect(findRole(after, "worker").escalateQuestionsToParent).toBe(!shipped);
  });
});

describe("标准 3：恢复默认", () => {
  it("标准 3：恢复一项，这一项从覆盖文件里消失，值回到默认，同一角色的别的项还在", async () => {
    const { model } = await shippedLead();
    const dirs = makeSettingsDirs(`[roles.lead]\nmodel = "${otherStrongModel(model)}"\neffort = "high"\n`);
    const result = await editOk(dirs, [reset(LEAD_MODEL)]);
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { effort: "high" } } });
    expect(result.changes).toEqual([{ path: LEAD_MODEL, from: otherStrongModel(model), to: model }]);
    expect(findRole(await loadAsStartup(dirs), "lead").model).toBe(model);
  });

  it("标准 3：整个角色都恢复后，不留这个角色的空段，备选的空段也不留，别的角色不动", async () => {
    const fallback = ["roles", "lead", "fallbacks", "spare"];
    const dirs = makeSettingsDirs([
      "[roles.lead]", 'effort = "high"', "", "[roles.lead.fallbacks.spare]", "order = 1", 'model = "claude-opus-5-5"', "",
      "[roles.worker]", 'effort = "low"', "",
    ].join("\n"));
    await editOk(dirs, [reset(LEAD_EFFORT), reset([...fallback, "order"]), reset([...fallback, "model"])]);
    expect(readOverrideDoc(dirs)).toEqual({ roles: { worker: { effort: "low" } } });
  });

  it("标准 3：最后一项也恢复后，覆盖文件里什么段都不剩，照样能加载", async () => {
    const dirs = makeSettingsDirs('[[roles]]\nid = "lead"\neffort = "high"\n');
    await editOk(dirs, [reset(LEAD_EFFORT)]);
    expect(readOverrideDoc(dirs)).toEqual({});
    expect((await loadAsStartup(dirs)).version).toBe((await loadOrchestrationConfig()).version);
  });
});

describe("标准 4：改成启动时会拒绝的值", () => {
  it.each([
    { name: "不认识的模型", path: LEAD_MODEL, value: "made-up-model-9" },
    { name: "低于最低档位的模型", path: LEAD_MODEL, value: "gemini-helium-high" },
    { name: "没有的 AI 程序", path: ["roles", "lead", "ai_program"], value: "no_such_program" },
    { name: "不认识的项", path: ["roles", "lead", "modle"], value: "claude-opus-5-5" },
    { name: "不认识的段", path: ["codings", "mode"], value: "serial" },
    { name: "类型不对的值", path: STALL_MINUTES, value: "twenty" },
  ])("标准 4：$name，错误指到这一项，什么文件都没动", async ({ path, value }) => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const before = snapshotFiles(dirs);
    const result = await edit(dirs, [set(path, value)]);
    expect(result).toEqual({
      ok: false, code: "INVALID_SETTINGS", otherIssues: [],
      itemIssues: [{ path, message: NOT_BLANK, hint: NOT_BLANK }],
    });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("标准 4：几项一起改，只要一项不合法就都不写，只指出不合法的那项", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const before = snapshotFiles(dirs);
    const result = await edit(dirs, [set(STALL_MINUTES, 25), set(LEAD_MODEL, "made-up-model-9")]);
    expect(result).toMatchObject({ ok: false, code: "INVALID_SETTINGS", itemIssues: [{ path: LEAD_MODEL }], otherIssues: [] });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("标准 4：错出在没改的那一项上，单独列出，不算到这次改的项头上", async () => {
    const dirs = makeSettingsDirs('[roles.lead]\ninvocation = "cli"\n');
    const result = await edit(dirs, [set(["roles", "lead", "ai_program"], "gemini_app")]);
    expect(result).toMatchObject({ ok: false, code: "INVALID_SETTINGS", itemIssues: [], otherIssues: [{ path: "roles.lead.invocation" }] });
  });
});

describe("标准 6：同时改、带版本号改", () => {
  /** 第一条命令停在写临时文件那一步，等第二条要么在等锁、要么已经做完，再往下走。没有锁的话第二条的改动会被盖掉。 */
  async function overlap(dirs: SettingsDirs, second: Partial<EditOrchestrationSettingsOptions>): Promise<OrchestrationSettingsEditResult> {
    const firstDone = Promise.withResolvers<undefined>();
    const secondSettled = Promise.withResolvers<undefined>();
    const runSecond = (): Promise<OrchestrationSettingsEditResult> => edit(dirs, [set(STALL_MINUTES, 25)], {
      ...second,
      waitForLock: async () => {
        secondSettled.resolve(undefined);
        await firstDone.promise;
      },
    }).finally(() => { secondSettled.resolve(undefined); });
    const secondRuns: Promise<OrchestrationSettingsEditResult>[] = [];
    await editOk(dirs, [set(LEAD_EFFORT, "max")], {
      fileActions: {
        rename: async (from, to) => {
          secondRuns.push(runSecond());
          await secondSettled.promise;
          await rename(from, to);
        },
      },
    }).finally(() => { firstDone.resolve(undefined); });
    const [secondRun] = secondRuns;
    if (secondRun === undefined) throw new Error("第一条命令没有经过换名这一步");
    return secondRun;
  }

  it("标准 6：两条命令同时改不同的项，两项都在", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const docBefore = readOverrideDoc(dirs);
    expect(await overlap(dirs, {})).toMatchObject({ ok: true });
    expect(readOverrideDoc(dirs)).toEqual(withValue(withValue(docBefore, LEAD_EFFORT, "max"), STALL_MINUTES, 25));
  });

  it("标准 6：等锁的时候别人改了，带着版本号的那条拿到锁以后再比，被退回", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const docBefore = readOverrideDoc(dirs);
    const { version } = await loadAsStartup(dirs);
    const result = await overlap(dirs, { expectedVersion: version });
    expect(result).toEqual({ ok: false, code: "VERSION_CONFLICT", currentVersion: (await loadAsStartup(dirs)).version });
    expect(readOverrideDoc(dirs)).toEqual(withValue(docBefore, LEAD_EFFORT, "max"));
  });

  it("标准 6：带着旧版本号来改被退回，什么都没动；换成现在的版本号就能改", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const seen = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
    const oldVersion = seen.ok ? seen.version : "";
    const { version } = await editOk(dirs, [set(LEAD_EFFORT, "max")], { expectedVersion: oldVersion });
    const before = snapshotFiles(dirs);
    expect(await edit(dirs, [set(STALL_MINUTES, 25)], { expectedVersion: oldVersion })).toEqual({ ok: false, code: "VERSION_CONFLICT", currentVersion: version });
    expect(snapshotFiles(dirs)).toEqual(before);
    await editOk(dirs, [set(STALL_MINUTES, 25)], { expectedVersion: version });
  });
});

describe("标准 7：覆盖文件原来不存在或是坏的", () => {
  it("标准 7：覆盖文件和目录都还没有，也能改，写出来的只有这一项", async () => {
    const dirs = makeSettingsDirs();
    const result = await editOk(dirs, [set(STALL_MINUTES, 25)]);
    expect(readOverrideDoc(dirs)).toEqual({ limits: { stall_minutes: 25 } });
    expect(result).toMatchObject({ backupFile: null, backupPathLocalOnly: null });
    expect(historyOf(dirs)).toHaveLength(1);
  });

  it.each([
    { name: "语法写错", text: '# 第一行\n\n[limits]\nstall_minutes = = 5\n', path: "", line: 4 },
    { name: "写着启动时不认的值", text: '# 第一行\n\n\n[roles.lead]\nmin_model_tier = "medium"\nmodel = "made-up-model-9"\n', path: "roles.lead.model", line: 6 },
  ])("标准 7：原来就$name，改和看都报出原文件里是哪一行，不覆盖", async ({ text, path, line }) => {
    const dirs = makeSettingsDirs(text);
    const before = snapshotFiles(dirs);
    const broken = { ok: false, code: "OVERRIDE_FILE_INVALID", issues: [{ path, line }] };
    expect(await edit(dirs, [set(LEAD_EFFORT, "max")])).toMatchObject(broken);
    expect(await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir })).toMatchObject(broken);
    expect(snapshotFiles(dirs)).toEqual(before);
  });
});

describe("标准 8：记录和改前的文件", () => {
  it("标准 8：同一刻改两次，各有一条记录和一份改前的文件，写明时间、谁改的、哪项、从什么改成什么", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const now = (): Date => new Date("2026-12-22T08:00:00.000Z");
    const first = await editOk(dirs, [set(LEAD_EFFORT, "max"), set(STALL_MINUTES, 25)], { now });
    const between = readFileSync(dirs.overrideFile, "utf8");
    const second = await editOk(dirs, [reset(LEAD_EFFORT)], { now, actor: "owner" });
    const stallBefore = (await loadOrchestrationConfig()).limits.stallMinutes;
    expect(historyOf(dirs)).toEqual([
      {
        at: "2026-12-22T08:00:00.000Z", actor: "liaison", backupFile: first.backupFile,
        changes: [{ path: LEAD_EFFORT, from: "high", to: "max" }, { path: STALL_MINUTES, from: stallBefore, to: 25 }],
      },
      { at: "2026-12-22T08:00:00.000Z", actor: "owner", backupFile: second.backupFile, changes: [{ path: LEAD_EFFORT, from: "max", to: null }] },
    ]);
    expect(backupsOf(dirs)).toEqual([first.backupFile, second.backupFile].sort());
    expect(readFileSync(first.backupPathLocalOnly ?? "missing", "utf8")).toBe(HANDWRITTEN);
    expect(readFileSync(second.backupPathLocalOnly ?? "missing", "utf8")).toBe(between);
  });

  it("标准 8：设成的值跟现在一样，等于没改：不重写文件，不留记录和改前的文件", async () => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    const before = snapshotFiles(dirs);
    expect(await editOk(dirs, [set(LEAD_EFFORT, "high"), reset(STALL_MINUTES)])).toMatchObject({ changes: [], backupFile: null });
    expect(snapshotFiles(dirs)).toEqual(before);
  });
});
