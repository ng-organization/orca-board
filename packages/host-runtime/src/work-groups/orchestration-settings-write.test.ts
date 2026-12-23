// 撤回也会出错、释放锁也会出错、文件不是 UTF-8、覆盖文件是软链接。验收测试只管「某一步失败、撤回顺利」。
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeSettingsDirs, readOverrideDoc, removeSettingsDirs, snapshotFiles, type SettingsDirs } from "./orchestration-settings-test-fixture.ts";
import { editOrchestrationSettings, readOrchestrationSettings, type EditOrchestrationSettingsOptions, type OrchestrationSettingsEditResult } from "./orchestration-settings.ts";

const ORIGINAL = "# 手写说明\n[limits]\nstall_minutes = 25\n";
const HISTORY_FILE = "orchestration-history.jsonl";
const locked: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of locked.splice(0)) chmodSync(path, 0o700);
  removeSettingsDirs();
});

const setStall = (dirs: SettingsDirs, value: number, extra: Partial<EditOrchestrationSettingsOptions> = {}): Promise<OrchestrationSettingsEditResult> =>
  editOrchestrationSettings({
    configDir: dirs.configDir, stateDir: dirs.stateDir, actor: "liaison",
    changes: [{ path: ["limits", "stall_minutes"], action: "set", value }], ...extra,
  });

const backupsOf = (dirs: SettingsDirs): readonly string[] => readdirSync(join(dirs.stateDir, "orchestration-backups"));
const recordFails = (before: () => void): Partial<EditOrchestrationSettingsOptions> => ({
  fileActions: {
    appendFile: (path) => {
      before();
      return Promise.reject(Object.assign(new Error(`ENOSPC: write '${path}'`), { code: "ENOSPC" }));
    },
  },
});

describe("撤回也会出错", () => {
  it("记录文件只读：记录写不进、也截不回去，原文件照样换回，什么都不多留", async () => {
    const dirs = makeSettingsDirs(ORIGINAL);
    mkdirSync(dirs.stateDir);
    const history = join(dirs.stateDir, HISTORY_FILE);
    writeFileSync(history, '{"at":"earlier"}\n');
    const before = snapshotFiles(dirs);
    chmodSync(history, 0o400);
    expect(await setStall(dirs, 30)).toEqual({ ok: false, code: "WRITE_FAILED", step: "record", errorCode: "EACCES" });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("撤回用的那份不见了：拿读到的原文写回去", async () => {
    const dirs = makeSettingsDirs(ORIGINAL);
    const before = snapshotFiles(dirs);
    const result = await setStall(dirs, 30, recordFails(() => {
      for (const name of readdirSync(dirs.configDir)) if (name.endsWith(".previous")) rmSync(join(dirs.configDir, name));
    }));
    expect(result).toEqual({ ok: false, code: "WRITE_FAILED", step: "record", errorCode: "ENOSPC" });
    expect(snapshotFiles(dirs)).toEqual(before);
  });

  it("原文件怎么都换不回去：不抛错，说明没换回、原文在哪份备份里，那份留着", async () => {
    const dirs = makeSettingsDirs(ORIGINAL);
    const result = await setStall(dirs, 30, recordFails(() => {
      rmSync(dirs.overrideFile);
      mkdirSync(join(dirs.overrideFile, "in-the-way"), { recursive: true });
    }));
    const [backupFile = "missing"] = backupsOf(dirs);
    expect(result).toEqual({ ok: false, code: "WRITE_FAILED", step: "record", errorCode: "ENOSPC", notRestored: { backupFile } });
    expect(readFileSync(join(dirs.stateDir, "orchestration-backups", backupFile), "utf8")).toBe(ORIGINAL);
    expect(readdirSync(dirs.configDir)).toEqual(["orchestration.toml"]);
  });
});

describe("释放锁出错", () => {
  it("改成以后配置目录变只读，锁和临时文件删不掉：改动已经生效，照样返回成功，不抛错", async () => {
    const dirs = makeSettingsDirs(ORIGINAL);
    const result = await setStall(dirs, 30, {
      fileActions: {
        appendFile: async (path, text) => {
          await appendFile(path, text);
          chmodSync(dirs.configDir, 0o500);
          locked.push(dirs.configDir);
        },
      },
    });
    expect(result).toMatchObject({ ok: true, changes: [{ from: 25, to: 30 }] });
    expect(readOverrideDoc(dirs)).toEqual({ limits: { stall_minutes: 30 } });
    expect(readFileSync(join(dirs.stateDir, HISTORY_FILE), "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  it("没改成、锁也释放不了：返回原来那个错，不带路径", async () => {
    const dirs = makeSettingsDirs(ORIGINAL);
    const result = await setStall(dirs, 30, {
      fileActions: {
        writeFile: () => {
          chmodSync(dirs.configDir, 0o500);
          locked.push(dirs.configDir);
          return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
        },
      },
    });
    expect(result).toEqual({ ok: false, code: "WRITE_FAILED", step: "backup", errorCode: "EIO" });
    expect(readFileSync(dirs.overrideFile, "utf8")).toBe(ORIGINAL);
  });
});

describe("覆盖文件本身特别", () => {
  it("不是合法 UTF-8：改的时候退回，说明哪一行，一个字节都不动；看跟启动一样照常", async () => {
    const dirs = makeSettingsDirs("");
    const bytes = Buffer.concat([Buffer.from("[limits]\n# "), Buffer.from([0xcb, 0xb5, 0xc3, 0xf7]), Buffer.from("\nstall_minutes = 25\n")]);
    writeFileSync(dirs.overrideFile, bytes);
    const result = await setStall(dirs, 30);
    expect(result).toMatchObject({ code: "OVERRIDE_FILE_INVALID", issues: [{ path: "", line: 2 }] });
    expect(JSON.stringify(result)).toContain("UTF-8");
    expect(readFileSync(dirs.overrideFile).equals(bytes)).toBe(true);
    expect(Object.keys(snapshotFiles(dirs))).toEqual([join("config", "orchestration.toml")]);
    expect(await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir })).toMatchObject({ ok: true });
  });

  it("带 BOM 的文件：改前那份逐字节相同", async () => {
    const dirs = makeSettingsDirs(`\uFEFF${ORIGINAL}`);
    const result = await setStall(dirs, 30);
    expect(result.ok).toBe(true);
    const [backupFile = "missing"] = backupsOf(dirs);
    expect(readFileSync(join(dirs.stateDir, "orchestration-backups", backupFile), "utf8")).toBe(`\uFEFF${ORIGINAL}`);
  });

  it.each([
    { name: "改成了", extra: {}, minutes: 30 },
    { name: "没记成、撤回了", extra: recordFails(() => undefined), minutes: 25 },
  ])("是软链接，$name：链接留着，内容在真文件里，真文件旁边不留东西", async ({ extra, minutes }) => {
    const dirs = makeSettingsDirs(ORIGINAL);
    const real = join(dirname(dirs.configDir), "dotfiles", "settings.toml");
    mkdirSync(dirname(real));
    renameSync(dirs.overrideFile, real);
    symlinkSync(real, dirs.overrideFile);
    expect((await setStall(dirs, 30, extra)).ok).toBe(minutes === 30);
    expect(lstatSync(dirs.overrideFile).isSymbolicLink()).toBe(true);
    expect(lstatSync(real).isFile()).toBe(true);
    expect(readOverrideDoc(dirs)).toEqual({ limits: { stall_minutes: minutes } });
    expect(readdirSync(dirname(real))).toEqual(["settings.toml"]);
  });

  it("隔离运行时，软链接指进交办人那份的目录就拒绝，不顺着链接写过去", async () => {
    vi.stubEnv("ORCA_ISOLATED_RUN", "1");
    const dirs = makeSettingsDirs("");
    rmSync(dirs.overrideFile);
    // 指向一个不存在的子目录：就算没拦住，也写不出任何东西。
    symlinkSync(join(userInfo().homedir, ".config", "orca-board", "missing-1365", "settings.toml"), dirs.overrideFile);
    await expect(setStall(dirs, 30)).rejects.toThrow("Refused in isolated run");
    expect(readdirSync(dirs.configDir)).toEqual(["orchestration.toml"]);
  });
});
