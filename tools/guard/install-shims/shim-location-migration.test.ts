import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createGuardTempDir, removeGuardTempDir } from "../../testing/real-program-guard/guard-workspace.ts";
import { migrateLegacyShimsIfNeeded, resolveInstallLocationPlan, type ResolvedInstallLocationPlan } from "./shim-location-migration.ts";

let root: string;
let env: Record<string, string>;

beforeEach(async () => {
  root = await createGuardTempDir("orca-shim-location-");
  env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
  };
  for (const name of ["config", "data", "state"]) await mkdir(join(root, name, "orca-board"), { recursive: true });
});

afterEach(async () => {
  await removeGuardTempDir(root);
});

function plan(params: { readonly binDir?: string; readonly installDir?: string } = {}): ResolvedInstallLocationPlan {
  return resolveInstallLocationPlan({ env, cwd: root, ...params });
}

it("默认装到 <XDG 数据目录>/orca-board-shims；设了 ORCA_HOME 就全跟着它走", () => {
  expect(plan()).toEqual({
    homeDir: join(root, "home"),
    binDir: join(root, "home", ".local", "bin"),
    isDefaultBinDir: true,
    installDir: join(root, "data", "orca-board-shims"),
    legacyInstallDir: join(root, "data", "orca-board", "shims"),
  });
  env["ORCA_HOME"] = join(root, "orca-home");
  expect(plan()).toMatchObject({
    binDir: join(root, "orca-home", "bin"),
    isDefaultBinDir: false,
    installDir: join(root, "orca-home", "shims"),
  });
});

it("显式传的 --bin-dir 就是默认位置（写法不同、经软链也算）时算默认，别的不算", async () => {
  const defaultBinDir = join(root, "home", ".local", "bin");
  await mkdir(defaultBinDir, { recursive: true });
  await symlink(defaultBinDir, join(root, "bin-link"));
  for (const binDir of [defaultBinDir, "home/.local/bin", join(root, "bin-link")]) {
    expect(plan({ binDir }).isDefaultBinDir, binDir).toBe(true);
  }
  for (const binDir of [join(root, "home", ".local"), join(root, "other-bin")]) {
    expect(plan({ binDir }), binDir).toMatchObject({ isDefaultBinDir: false, installDir: join(root, "data", "orca-board-shims") });
  }
});

it("拒绝装进 orca 默认的配置、数据、状态目录：本身、里面、经软链绕进去都算，设了 ORCA_HOME 等变量也不变", async () => {
  await symlink(join(root, "data", "orca-board"), join(root, "via-data"));
  await symlink(join(root, "state"), join(root, "via-state"));
  const cases = [
    ["配置目录", "config/orca-board"],
    ["配置目录", "config/orca-board/shims"],
    ["数据目录", "data/orca-board"],
    ["数据目录", "data/orca-board/shims"],
    ["数据目录", "data/orca-board/not-yet/deeper"],
    ["数据目录", "data/x/../orca-board"],
    ["数据目录", "via-data"],
    ["数据目录", "via-data/shims"],
    ["状态目录", "state/orca-board"],
    ["状态目录", "state/orca-board/shims"],
    ["状态目录", "via-state/orca-board/not-yet/shims"],
  ] as const;
  const expectAllRefused = (): void => {
    for (const [label, dir] of cases) {
      for (const installDir of [dir, join(root, dir)]) {
        expect(() => plan({ installDir }), installDir).toThrow(label);
        expect(() => plan({ installDir }), installDir).toThrow(join(root, "data", "orca-board-shims"));
      }
    }
  };
  expectAllRefused();
  Object.assign(env, {
    ORCA_HOME: join(root, "orca-home"),
    ORCA_DATA_DIR: join(root, "data-elsewhere"),
    ORCA_STATE_DIR: join(root, "state-elsewhere"),
  });
  expectAllRefused();
});

it("受保护目录那一头本身是软链时，写真实路径也拒绝", async () => {
  for (const [key, name] of [["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"]] as const) {
    await symlink(join(root, name), join(root, `${name}-link`));
    env[key] = join(root, `${name}-link`);
    expect(() => plan({ installDir: join(root, name, "orca-board", "shims") }), key).toThrow("拒绝");
  }
});

it("不多拦：名字相近的兄弟目录、受保护目录的上级、<ORCA_HOME>/data 下照常装", () => {
  env["ORCA_HOME"] = join(root, "orca-home");
  for (const dir of ["data/orca-board-shims", "data/orca-boardx", "data", "orca-home/data", "orca-home/data/shims"]) {
    expect(plan({ installDir: dir }).installDir).toBe(join(root, dir));
  }
});

function migrate(isDefaultBinDir: boolean): ReturnType<typeof migrateLegacyShimsIfNeeded> {
  return migrateLegacyShimsIfNeeded({
    legacyDir: join(root, "data", "orca-board", "shims"),
    installDir: join(root, "data", "orca-board-shims"),
    isDefaultBinDir,
  });
}

async function seedLegacy(): Promise<string> {
  const orcaData = join(root, "data", "orca-board");
  const release = join(orcaData, "shims", "releases", "v1");
  await mkdir(release, { recursive: true });
  await writeFile(join(release, "manifest.json"), "{}\n", { mode: 0o444 });
  await chmod(release, 0o555);
  await mkdir(join(orcaData, "shims.keep"));
  await writeFile(join(orcaData, "shims-notes.txt"), "不是旧位置\n", "utf8");
  await writeFile(join(orcaData, "orca-board.sqlite"), "fake\n", "utf8");
  return orcaData;
}

it("传了别的 --bin-dir 就不动旧位置；默认位置时只删旧的 shims/，迁过以后不再提", async () => {
  const orcaData = await seedLegacy();
  const legacyDir = join(orcaData, "shims");
  expect(await migrate(false)).toEqual({ status: "deferred_custom_bin_dir", legacyDir });
  expect((await lstat(join(legacyDir, "releases", "v1", "manifest.json"))).isFile()).toBe(true);

  expect(await migrate(true)).toEqual({ status: "migrated", legacyDir });
  expect((await readdir(orcaData)).sort()).toEqual(["orca-board.sqlite", "shims-notes.txt", "shims.keep"]);
  expect(await migrate(true)).toEqual({ status: "none" });
  expect(await migrate(false)).toEqual({ status: "none" });
});

it("旧位置删不掉时报错，写明新替身已生效、旧路径和手动删除命令", async () => {
  const orcaData = await seedLegacy();
  await chmod(orcaData, 0o555);
  await expect(access(orcaData, constants.W_OK), "前提：上级目录不可写（以 root 跑时造不出来）").rejects.toThrow();
  const legacyDir = join(orcaData, "shims");
  await expect(migrate(true)).rejects.toThrow(`chmod -R u+w '${legacyDir}' && rm -rf '${legacyDir}'`);
  await expect(migrate(true)).rejects.toThrow("启动文件已切换生效");
});
