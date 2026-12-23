// 改编排设置中途出错（标准 5）、原文件有启动时不认的值（标准 7 的后一种）、返回值不带私密内容（标准 9）。接口约定见 orchestration-settings.test.ts 开头。
// 被杀和两个进程同时改要真起子进程，这个包里不许，不在这份里。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadOrchestrationConfig } from "../config/orchestration-config.ts";
import {
  findRole, loadAsStartup, makeSettingsDirs, readOverrideDoc, removeSettingsDirs, snapshotFiles, type SettingsDirs,
} from "./orchestration-settings-test-fixture.ts";
import {
  editOrchestrationSettings,
  readOrchestrationSettings,
  type EditOrchestrationSettingsOptions,
  type OrchestrationSettingChange,
  type OrchestrationSettingsEditResult,
  type OrchestrationSettingsFileActions,
} from "./orchestration-settings.ts";

const HANDWRITTEN = '# 手写说明\n[roles.lead]\neffort = "high" # 行尾注释\n\n[limits]\nstall_minutes = 25\n';
const LEAD_EFFORT = ["roles", "lead", "effort"];

afterEach(removeSettingsDirs);

function edit(
  dirs: SettingsDirs, changes: readonly OrchestrationSettingChange[], extra: Partial<EditOrchestrationSettingsOptions> = {},
): Promise<OrchestrationSettingsEditResult> {
  return editOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, actor: "liaison", changes, ...extra });
}

const editEffort = (
  dirs: SettingsDirs, value: string, extra: Partial<EditOrchestrationSettingsOptions> = {},
): Promise<OrchestrationSettingsEditResult> => edit(dirs, [{ path: LEAD_EFFORT, action: "set", value }], extra);

/** 跟系统真报的一样：错误信息里带着完整路径。 */
const diskError = (code: string, path: string): Error => Object.assign(new Error(`${code}: write failed, open '${path}'`), { code });

const isTemporary = (dirs: SettingsDirs, path: string): boolean => dirname(path) === dirs.configDir && path !== dirs.overrideFile;

type Fault = (dirs: SettingsDirs) => Partial<OrchestrationSettingsFileActions>;

/** 写进去一半，然后磁盘满。 */
const diskFullWhen = (matches: (dirs: SettingsDirs, path: string) => boolean): Fault => (dirs) => ({
  writeFile: async (path, text) => {
    if (!matches(dirs, path)) return writeFile(path, text);
    await writeFile(path, text.slice(0, text.length / 2));
    throw diskError("ENOSPC", path);
  },
});

const renameFails: Fault = (dirs) => ({
  rename: (from, to) => Promise.reject(diskError("EIO", to === dirs.overrideFile ? to : from)),
});

const historyDiskFull: Fault = () => ({
  appendFile: async (path, text) => {
    await appendFile(path, text.slice(0, text.length / 2));
    throw diskError("ENOSPC", path);
  },
});

/** 读回来的仍是合法的 TOML，只是值不一样：光看「能不能解析」查不出来。 */
const readsBackDifferently: Fault = (dirs) => ({
  readFile: async (path) => {
    const text = await readFile(path, "utf8");
    return isTemporary(dirs, path) ? text.replace("25", "26") : text;
  },
});

const FAULTS: readonly { readonly name: string; readonly fault: Fault; readonly step: string; readonly errorCode: string | null }[] = [
  { name: "写改前那份时磁盘满", fault: diskFullWhen((dirs, path) => !isTemporary(dirs, path)), step: "backup", errorCode: "ENOSPC" },
  { name: "写临时文件时磁盘满", fault: diskFullWhen(isTemporary), step: "write", errorCode: "ENOSPC" },
  { name: "读回来对不上", fault: readsBackDifferently, step: "verify", errorCode: null },
  { name: "换名失败", fault: renameFails, step: "rename", errorCode: "EIO" },
  { name: "写记录时磁盘满", fault: historyDiskFull, step: "record", errorCode: "ENOSPC" },
];

describe("标准 5：中途出错，原文件逐字节不变，什么都不多留", () => {
  it.each(FAULTS)("标准 5、8：$name，跟改之前一模一样，下次照样能改", async ({ fault, step, errorCode }) => {
    const dirs = makeSettingsDirs(HANDWRITTEN);
    expect(await editEffort(dirs, "max")).toMatchObject({ ok: true });
    const before = snapshotFiles(dirs);
    expect(await editEffort(dirs, "low", { fileActions: fault(dirs) })).toEqual({ ok: false, code: "WRITE_FAILED", step, errorCode });
    expect(snapshotFiles(dirs)).toEqual(before);
    expect(await editEffort(dirs, "low")).toMatchObject({ ok: true, changes: [{ from: "max", to: "low" }] });
  });

  it.each(FAULTS.filter(({ step }) => step === "rename" || step === "record"))(
    "标准 5、7：覆盖文件原来不存在，$name，之后还是不存在", async ({ fault, step }) => {
      const dirs = makeSettingsDirs();
      expect(await editEffort(dirs, "low", { fileActions: fault(dirs) })).toMatchObject({ ok: false, code: "WRITE_FAILED", step });
      expect(existsSync(dirs.overrideFile)).toBe(false);
    },
  );
});

describe("标准 7：语法没坏、只是有启动时不认的值，改对了就放行", () => {
  const BAD_MODEL = '# 手写说明\n[roles.lead]\nmin_model_tier = "light"\nmodel = "made-up-model-9"\n';
  const LEAD_MODEL = ["roles", "lead", "model"];
  const LIAISON_PROGRAM = ["roles", "liaison", "ai_program"];
  const FIX_MODEL: OrchestrationSettingChange = { path: LEAD_MODEL, action: "set", value: "claude-opus-4-8" };
  const RESET_MODEL: OrchestrationSettingChange = { path: LEAD_MODEL, action: "reset" };

  it.each([
    { name: "设成对的值", change: FIX_MODEL, doc: { min_model_tier: "light", model: "claude-opus-4-8" } },
    { name: "恢复默认", change: RESET_MODEL, doc: { min_model_tier: "light" } },
  ])("标准 7：把不认的那一项$name，写进去，能重新加载，改前那份和记录照留", async ({ change, doc }) => {
    const dirs = makeSettingsDirs(BAD_MODEL);
    const result = await edit(dirs, [change]);
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: doc } });
    const after = await loadAsStartup(dirs);
    const backupFile = readdirSync(join(dirs.stateDir, "orchestration-backups"))[0] ?? "missing";
    const backupPathLocalOnly = join(dirs.stateDir, "orchestration-backups", backupFile);
    const changes = [{ path: LEAD_MODEL, from: "made-up-model-9", to: findRole(after, "lead").model }];
    expect(result).toEqual({ ok: true, version: after.version, changes, backupFile, backupPathLocalOnly });
    expect(readFileSync(backupPathLocalOnly, "utf8")).toBe(BAD_MODEL);
    const history = readFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), "utf8");
    expect(parseJson(history, z.unknown())).toMatchObject({ actor: "liaison", changes, backupFile });
  });

  it("标准 7：有两处不认的值，只改对一处仍退回，只报剩下那处在原文件里的行号，文件不动；两处一起改对就放行", async () => {
    const dirs = makeSettingsDirs(`${BAD_MODEL}\n# 另一处\n\n[roles.liaison]\nai_program = "no_such_program"\n`);
    const before = snapshotFiles(dirs);
    const result = await edit(dirs, [FIX_MODEL]);
    expect(result).toMatchObject({ ok: false, code: "OVERRIDE_FILE_INVALID", issues: [{ path: LIAISON_PROGRAM.join("."), line: 9 }] });
    expect(snapshotFiles(dirs)).toEqual(before);
    expect(await edit(dirs, [FIX_MODEL, { path: LIAISON_PROGRAM, action: "reset" }])).toMatchObject({ ok: true });
    expect(readOverrideDoc(dirs)).toEqual({ roles: { lead: { min_model_tier: "light", model: "claude-opus-4-8" } } });
  });

  it("标准 6、7：看过以后文件被写坏，带着看时的版本号来改，就算改得对也退回", async () => {
    const dirs = makeSettingsDirs(BAD_MODEL);
    const before = snapshotFiles(dirs);
    const { version } = await loadOrchestrationConfig();
    const result = await edit(dirs, [FIX_MODEL], { expectedVersion: version });
    expect(result).toMatchObject({ ok: false, code: "OVERRIDE_FILE_INVALID", issues: [{ path: LEAD_MODEL.join("."), line: 4 }] });
    expect(snapshotFiles(dirs)).toEqual(before);
  });
});

describe("标准 9：给网页看的内容里没有邮箱、密钥、本机绝对路径", () => {
  const PRIVATE_BINDING = [
    "[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "acct-a"', 'adapter = "custom"',
    'account_ref = "someone@example.com"', 'command = "/opt/example/bin/swap"', 'extra_args = ["placeholder-token"]', "",
  ].join("\n");

  function leaksIn(dirs: SettingsDirs, value: unknown): readonly string[] {
    const text = JSON.stringify(value);
    return ["someone@example.com", "/opt/example", "placeholder-token", dirs.rootName].filter((secret) => text.includes(secret));
  }

  it("标准 9：看到的内容里没有，账号只给短名", async () => {
    const dirs = makeSettingsDirs(`${HANDWRITTEN}\n${PRIVATE_BINDING}`);
    const view = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir });
    expect(view).toMatchObject({ ok: true, choices: { accounts: [{ alias: "acct-a" }] } });
    expect(leaksIn(dirs, view)).toEqual([]);
  });

  it("标准 9：改成功时，完整路径只在 backupPathLocalOnly 这一个字段里，记录里也没有", async () => {
    const dirs = makeSettingsDirs(`${HANDWRITTEN}\n${PRIVATE_BINDING}`);
    const result = await editEffort(dirs, "max");
    expect(result.ok && result.backupPathLocalOnly).toContain(dirs.rootName);
    expect(leaksIn(dirs, { ...result, backupPathLocalOnly: null })).toEqual([]);
    expect(leaksIn(dirs, readFileSync(join(dirs.stateDir, "orchestration-history.jsonl"), "utf8"))).toEqual([]);
    expect(result).toMatchObject({ backupFile: basename(result.ok ? (result.backupPathLocalOnly ?? "") : "") });
  });

  it("标准 9：值不合法、版本号旧了、写不进去时的返回值里都没有", async () => {
    const dirs = makeSettingsDirs(`${HANDWRITTEN}\n${PRIVATE_BINDING}`);
    const { version } = await loadAsStartup(dirs);
    const failed = [
      await editEffort(dirs, "no-such-effort"),
      await editEffort(dirs, "max", { expectedVersion: `${version}-old` }),
      await editEffort(dirs, "max", { fileActions: diskFullWhen(isTemporary)(dirs) }),
      await editEffort(dirs, "max", { fileActions: renameFails(dirs) }),
    ];
    expect(failed.map((result) => (result.ok ? "ok" : result.code))).toEqual(["INVALID_SETTINGS", "VERSION_CONFLICT", "WRITE_FAILED", "WRITE_FAILED"]);
    expect(leaksIn(dirs, failed)).toEqual([]);
  });

  it.each([
    { name: "紧挨着邮箱", neighbour: 'account_ref = "someone@example.com"' },
    { name: "紧挨着密钥", neighbour: 'extra_args = ["placeholder-token"]' },
    { name: "紧挨着本机路径", neighbour: 'command = "/opt/example/bin/swap"' },
  ])("标准 9：文件写坏的地方$name，报得出哪一行，但不把邻近内容带出来", async ({ neighbour }) => {
    const lines = PRIVATE_BINDING.split("\n");
    const at = lines.indexOf(neighbour) + 1;
    const dirs = makeSettingsDirs([...lines.slice(0, at), "lendable = maybe", ...lines.slice(at)].join("\n"));
    const results = [await editEffort(dirs, "max"), await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir })];
    for (const result of results) expect(result).toMatchObject({ code: "OVERRIDE_FILE_INVALID", issues: [{ line: at + 1 }] });
    expect(leaksIn(dirs, results)).toEqual([]);
  });
});
