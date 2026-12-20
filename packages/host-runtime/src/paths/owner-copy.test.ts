// #205 验收测试（host-runtime 一侧）：隔离运行标记、交办人那份的清单、判断函数；1a 的四种来路由判断函数给结论。
// 纯函数测试，不起进程，也不读写交办人那份的任何文件（只在临时目录里建一个指向系统账号家目录的符号链接）。
// 交办人那份一律按系统账号家目录算（userInfo），不看 HOME 变量。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DARWIN_LABEL,
  DEFAULT_SERVICE_NAME,
  ORCA_ISOLATED_RUN_ENV,
  canonicalizePath,
  findOwnerCopyCollisions,
  isIsolatedRun,
  resolveRuntimePaths,
} from "../index.ts";

const SYS = userInfo().homedir;
const OWNER = {
  configDir: join(SYS, ".config", "orca-board"),
  configFile: join(SYS, ".config", "orca-board", "config.toml"),
  credentialFile: join(SYS, ".config", "orca-board", "owner-credential.json"),
  dataDir: join(SYS, ".local", "share", "orca-board"),
  stateDir: join(SYS, ".local", "state", "orca-board"),
  logDir: join(SYS, ".local", "state", "orca-board", "logs"),
  unitFile: join(SYS, ".config", "systemd", "user", "orca-board.service"),
  plistFile: join(SYS, "Library", "LaunchAgents", "io.orca-board.server.plist"),
};
const HAN = /\p{Script=Han}/u;

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-owner-copy-205-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv("ORCA_ISOLATED_RUN", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}${sep}orca-owner-copy-205-`)) rmSync(dir, { recursive: true, force: true });
  }
});

function messages(input: Parameters<typeof findOwnerCopyCollisions>[0]): string[] {
  return findOwnerCopyCollisions(input).map((c) => c.message);
}

interface CollisionSummary {
  readonly count: number;
  readonly hasCode: boolean;
  readonly englishMessage: boolean;
  readonly namesIt: boolean;
}

const ONE_NAMED_COLLISION: CollisionSummary = { count: 1, hasCode: true, englishMessage: true, namesIt: true };

/** One collision for the given input: with an error code, an English message, and naming one of `mentions`. */
function summarize(input: Parameters<typeof findOwnerCopyCollisions>[0], mentions: readonly string[]): CollisionSummary {
  const found = findOwnerCopyCollisions(input);
  return {
    count: found.length,
    hasCode: found.every((c) => /\S/u.test(c.code)),
    englishMessage: found.every((c) => /\S/u.test(c.message) && !HAN.test(c.message)),
    namesIt: found.some((c) => mentions.some((m) => c.message.includes(m))),
  };
}

describe("#205 1 隔离运行标记：变量名 ORCA_ISOLATED_RUN，值非空算设了，只看本进程自己的 process.env", () => {
  it("#205 1 标记变量名", () => {
    expect(ORCA_ISOLATED_RUN_ENV).toBe("ORCA_ISOLATED_RUN");
  });

  it("#205 1 process.env 里没有、为空时不算设了，非空算设了", () => {
    vi.stubEnv("ORCA_ISOLATED_RUN", undefined);
    expect(isIsolatedRun()).toBe(false);
    vi.stubEnv("ORCA_ISOLATED_RUN", "");
    expect(isIsolatedRun()).toBe(false);
    vi.stubEnv("ORCA_ISOLATED_RUN", "1");
    expect(isIsolatedRun()).toBe(true);
  });

  it("#205 1 不看调用方传进来的环境对象", () => {
    vi.stubEnv("ORCA_ISOLATED_RUN", undefined);
    const withCallerEnv: unknown = Reflect.apply(isIsolatedRun, undefined, [{ ORCA_ISOLATED_RUN: "1" }]);
    expect(withCallerEnv).toBe(false);
  });

  it("#205 1 默认服务名 orca-board 和 macOS 标签 io.orca-board.server 由 host-runtime 定", () => {
    expect(DEFAULT_SERVICE_NAME).toBe("orca-board");
    expect(DEFAULT_DARWIN_LABEL).toBe("io.orca-board.server");
  });
});

describe("#205 1a 判断函数：本套目录等于、在里面、包含交办人那份的目录都算撞上", () => {
  it.each([OWNER.configDir, OWNER.dataDir, OWNER.stateDir, OWNER.logDir])("#205 1a 等于交办人那份的目录 %s", (dir) => {
    expect(summarize({ dirs: [dir] }, [dir])).toEqual(ONE_NAMED_COLLISION);
  });

  it.each([join(OWNER.dataDir, "sub", "deeper"), join(OWNER.stateDir, "logs", "x"), join(OWNER.configDir, "nested")])(
    "#205 1a 在交办人那份的目录里面 %s",
    (dir) => {
      expect(summarize({ dirs: [dir] }, [OWNER.dataDir, OWNER.stateDir, OWNER.configDir])).toEqual(ONE_NAMED_COLLISION);
    },
  );

  it.each([join(SYS, ".local"), join(SYS, ".config"), SYS, "/"])("#205 1a 包含交办人那份的目录 %s", (dir) => {
    expect(findOwnerCopyCollisions({ dirs: [dir] }).length).toBeGreaterThan(0);
  });

  it("#205 1a 末尾斜杠和相对路径先转成绝对路径、去掉末尾斜杠再比", () => {
    expect(summarize({ dirs: [`${OWNER.dataDir}/`] }, [OWNER.dataDir])).toEqual(ONE_NAMED_COLLISION);
    const relativeDir = relative(process.cwd(), OWNER.dataDir);
    expect(summarize({ dirs: [relativeDir] }, [OWNER.dataDir, relativeDir])).toEqual(ONE_NAMED_COLLISION);
  });

  it("#205 1a 能解开的符号链接都解开（路径后半段还不存在也一样）", () => {
    const link = join(tempDir(), "home-link");
    symlinkSync(SYS, link);
    const viaLink = join(link, ".local", "share", "orca-board");
    expect(summarize({ dirs: [viaLink] }, [viaLink, OWNER.dataDir])).toEqual(ONE_NAMED_COLLISION);
    expect(findOwnerCopyCollisions({ dirs: [link] }).length).toBeGreaterThan(0);
  });

  it("#205 1a 名字前缀相同但不是同一个目录、临时目录、systemd/user 文件夹本身：不算撞上", () => {
    const dirs = [
      join(SYS, ".local", "share", "orca-board-other"),
      join(SYS, ".config", "orca-boardx"),
      join(SYS, ".local", "bin-other"),
      join(SYS, ".config", "systemd", "user"),
      tempDir(),
    ];
    expect(findOwnerCopyCollisions({ dirs })).toEqual([]);
  });

  it("#825 传给目录检查的 ~/.local/bin 包含受保护启动器或替身文件时被拦下", () => {
    const binDir = join(SYS, ".local", "bin");
    const collisions = findOwnerCopyCollisions({ dirs: [binDir] });
    expect(collisions).toHaveLength(1);
    expect(collisions[0]?.code).toBe("OWNER_COPY_DIR_COLLISION");
    expect(collisions[0]?.message).toContain(binDir);
  });

  it("#205 1a 交办人那份按系统账号家目录算，不看 HOME 变量", () => {
    const fakeHome = tempDir();
    vi.stubEnv("HOME", fakeHome);
    expect(findOwnerCopyCollisions({ dirs: [join(fakeHome, ".local", "share", "orca-board")] })).toEqual([]);
    expect(summarize({ dirs: [OWNER.dataDir] }, [OWNER.dataDir])).toEqual(ONE_NAMED_COLLISION);
  });
});

describe("#205 1d 判断函数：本套配置文件和凭证、数据和状态目录里的文件算撞上；账号级文件不管", () => {
  it.each([OWNER.configFile, OWNER.credentialFile, join(OWNER.dataDir, "orca-board.sqlite"), join(OWNER.stateDir, "server.lock")])(
    "#205 1d 撞上 %s",
    (file) => {
      expect(summarize({ files: [file] }, [file])).toEqual(ONE_NAMED_COLLISION);
    },
  );

  it("#974 悬空符号链接指向交办人 ~/.claude/settings.json 或 ~/.local/bin/orca-claude-statusline 时被拦下", () => {
    const dir = tempDir();
    const claudeSettings = join(SYS, ".claude", "settings.json");
    const statuslineBin = join(SYS, ".local", "bin", "orca-claude-statusline");
    const settingsLink = join(dir, "dangling-settings.json");
    const statuslineLink = join(dir, "dangling-statusline");
    symlinkSync(claudeSettings, settingsLink);
    symlinkSync(statuslineBin, statuslineLink);
    expect(summarize({ files: [settingsLink] }, [canonicalizePath(claudeSettings)])).toEqual(ONE_NAMED_COLLISION);
    expect(summarize({ files: [statuslineLink] }, [canonicalizePath(statuslineBin)])).toEqual(ONE_NAMED_COLLISION);
  });

  it("#974 经符号链接目录的相对悬空符号链接先真实化父目录再解析目标，不漏过隔离守卫", () => {
    const root = tempDir();
    const realHome = join(root, "real-home");
    const subDir = join(realHome, "sub");
    const otherDir = join(root, "other", "a", "b", "c", "d", "e");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    symlinkSync(join("..", ".claude", "settings.json"), join(subDir, "dangling-settings"));
    symlinkSync(subDir, join(otherDir, "L"));
    const viaSymlinkDir = join(otherDir, "L", "dangling-settings");
    expect(canonicalizePath(viaSymlinkDir)).toBe(join(realpathSync(realHome), ".claude", "settings.json"));

    const nonExistentOwnerFile = join(canonicalizePath(OWNER.dataDir), "non-existent-dangling-target-974.sqlite");
    const relToOwner = relative(realpathSync(subDir), nonExistentOwnerFile);
    symlinkSync(relToOwner, join(subDir, "dangling-owner"));
    const viaOwnerSymlinkDir = join(otherDir, "L", "dangling-owner");
    expect(canonicalizePath(viaOwnerSymlinkDir)).toBe(nonExistentOwnerFile);
    expect(summarize({ files: [viaOwnerSymlinkDir] }, [nonExistentOwnerFile])).toEqual(ONE_NAMED_COLLISION);
  });

  it("#974 循环符号链接不会死循环，并能稳定返回规范路径", () => {
    const root = tempDir();
    const selfLink = join(root, "self");
    const linkA = join(root, "loop-a");
    const linkB = join(root, "loop-b");
    symlinkSync(selfLink, selfLink);
    symlinkSync(linkB, linkA);
    symlinkSync(linkA, linkB);
    expect(() => canonicalizePath(selfLink)).not.toThrow();
    expect(() => canonicalizePath(linkA)).not.toThrow();
    expect(() => findOwnerCopyCollisions({ files: [selfLink, linkA] })).not.toThrow();
  });

  it("#205 1d 发版私钥 release-keys/ 不算撞上；私人词 gitleaks-private.toml 按 #825 / ADR 0028 拦截", () => {
    const releaseKey = join(OWNER.configDir, "release-keys", "release-signing.key.pem");
    expect(findOwnerCopyCollisions({ files: [releaseKey] })).toEqual([]);
    const privateGitleaks = join(OWNER.configDir, "gitleaks-private.toml");
    expect(summarize({ files: [privateGitleaks] }, [privateGitleaks])).toEqual(ONE_NAMED_COLLISION);
  });
});

describe("#205 1b 1c 判断函数：端口只看是不是 47821", () => {
  it("#205 1b 1c 47821 算撞上，报错写明端口", () => {
    expect(summarize({ ports: [47821] }, ["47821"])).toEqual(ONE_NAMED_COLLISION);
  });

  it("#205 1b 1c 0 和别的端口不算撞上", () => {
    expect(findOwnerCopyCollisions({ ports: [0, 47820, 47822, 48000, 65535] })).toEqual([]);
  });
});

describe("#205 1e 判断函数：服务名、macOS 标签、单元文件和 plist", () => {
  it.each(["orca-board", "io.orca-board.server"])("#205 1e 服务名 %s 算撞上", (name) => {
    expect(summarize({ serviceNames: [name] }, [name])).toEqual(ONE_NAMED_COLLISION);
  });

  it.each([OWNER.unitFile, OWNER.plistFile])("#205 1e 单元文件 %s 算撞上", (file) => {
    expect(summarize({ serviceFiles: [file] }, [file])).toEqual(ONE_NAMED_COLLISION);
  });

  it("#205 1e 隔离出来的服务名和同一文件夹里别的单元文件不算撞上", () => {
    expect(
      findOwnerCopyCollisions({
        serviceNames: ["orca-board-1a2b3c4d", "io.orca-board.s-1a2b3c4d", "my-board"],
        serviceFiles: [join(SYS, ".config", "systemd", "user", "orca-board-1a2b3c4d.service"), join(SYS, ".config", "systemd", "user", "other.service")],
      }),
    ).toEqual([]);
  });
});

describe("#205 1 判断函数返回撞了哪几样，每样带错误码和英文说明", () => {
  it("#205 1 一次给多样：撞了几样返回几样，目录、端口、服务名的错误码各不相同", () => {
    const clean = tempDir();
    const found = findOwnerCopyCollisions({
      dirs: [OWNER.dataDir, clean],
      ports: [47821, 0],
      serviceNames: ["orca-board", "orca-board-1a2b3c4d"],
    });
    expect(found).toHaveLength(3);
    for (const item of found) {
      expect(item.code).toMatch(/\S/u);
      expect(item.message).toMatch(/\S/u);
      expect(item.message).not.toMatch(HAN);
      expect(item.message).not.toContain(clean);
    }
    expect(new Set(found.map((item) => item.code)).size).toBe(3);
  });

  it("#205 1 什么都不给就什么都没撞", () => {
    expect(findOwnerCopyCollisions({})).toEqual([]);
  });
});

describe("#205 1a 后台本套目录的四种来路：照现有算法算出目录，判断函数给出正确结论", () => {
  function collisionsFor(env: Readonly<Record<string, string>>): string[] {
    const p = resolveRuntimePaths({ env });
    return messages({ dirs: [p.configDir, p.dataDir, p.stateDir, p.logDir], files: [p.configFile, p.credentialsFile] });
  }

  it.each([
    { source: "HOME 是系统账号家目录", env: { HOME: SYS } },
    { source: "HOME 为空（退回系统账号家目录）", env: { HOME: "" } },
  ])("#205 1a $source：配置、数据、状态目录都撞上", ({ env }) => {
    const found = collisionsFor(env).join("\n");
    for (const dir of [OWNER.configDir, OWNER.dataDir, OWNER.stateDir]) expect(found).toContain(dir);
  });

  it("#205 1a ORCA_HOME 指进交办人那份：撞上；指到临时目录：不撞", () => {
    const home = tempDir();
    expect(collisionsFor({ HOME: home, ORCA_HOME: join(OWNER.dataDir, "iso") }).length).toBeGreaterThan(0);
    expect(collisionsFor({ HOME: home, ORCA_HOME: join(home, "iso") })).toEqual([]);
  });

  it("#205 1a ORCA_DATA_DIR、ORCA_STATE_DIR、ORCA_LOG_DIR 指进去：只撞指进去的那几个", () => {
    const home = tempDir();
    const data = collisionsFor({ HOME: home, ORCA_DATA_DIR: join(OWNER.dataDir, "x") });
    expect(data).toHaveLength(1);
    expect(data[0]).toContain(OWNER.dataDir);
    expect(collisionsFor({ HOME: home, ORCA_STATE_DIR: OWNER.stateDir })).toHaveLength(2);
    const log = collisionsFor({ HOME: home, ORCA_LOG_DIR: OWNER.logDir });
    expect(log).toHaveLength(1);
    expect(log[0]).toContain(OWNER.logDir);
    expect(collisionsFor({ HOME: home })).toEqual([]);
  });
});
