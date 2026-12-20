// 验收测试：#974（#972 对话额度 1/4）第 4 条——Claude 配置目录解析与隔离守卫加严。
// resolveClaudeConfigDir 经包入口命名空间按名字取（工人动手前类型检查照样过）；路径一律用假目录，不碰本机真实 Claude Code 设置。
// 隔离守卫只做判断不写文件：只在临时目录里建一个指向系统账号家目录的符号链接，交办人那份一律按系统账号家目录（userInfo）算。
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as hostRuntimeNamespace from "../index.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../index.ts";

const SYS = userInfo().homedir;
const OWNER_CLAUDE_SETTINGS = join(SYS, ".claude", "settings.json");
const OWNER_STATUSLINE_WRAPPER = join(SYS, ".local", "bin", "orca-claude-statusline");
const FAKE_HOME = join(sep, "fake-974", "home", "quota-tester");
const FAKE_ORCA_HOME = join(sep, "fake-974", "orca-home");
const INHERITED_CLAUDE_CONFIG_DIR = join(sep, "fake-974", "inherited-claude-config");
const EXPLICIT_CLAUDE_CONFIG_DIR = join(sep, "fake-974", "explicit-claude-config");
const TEMP_PREFIX = "orca-claude-config-974-";

type EnvMap = Readonly<Record<string, string | undefined>>;

function resolveClaudeConfigDir(options?: Readonly<Record<string, unknown>>): unknown {
  const fn: unknown = Reflect.get(hostRuntimeNamespace, "resolveClaudeConfigDir");
  if (typeof fn !== "function") throw new Error("resolveClaudeConfigDir is not exported from @orca-board/host-runtime");
  return Reflect.apply(fn, undefined, options === undefined ? [] : [options]);
}

/** 本进程环境与传入的 env 保持一致，实现读哪一份都得到同一个结论。 */
function stubProcessEnv(env: EnvMap): void {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

const NORMAL_ENV: EnvMap = { HOME: FAKE_HOME, ORCA_HOME: undefined, CLAUDE_CONFIG_DIR: INHERITED_CLAUDE_CONFIG_DIR };
const ISOLATED_ENV: EnvMap = { ...NORMAL_ENV, ORCA_HOME: FAKE_ORCA_HOME };

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}${sep}${TEMP_PREFIX}`)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("#974 验收 4① resolveClaudeConfigDir 不跟继承的 CLAUDE_CONFIG_DIR，隔离模式落在 ORCA_HOME 下", () => {
  it("#974 验收 4① 正常模式：设了继承的 CLAUDE_CONFIG_DIR 仍返回 <effectiveHome>/.claude", () => {
    stubProcessEnv(NORMAL_ENV);
    expect(resolveClaudeConfigDir({ env: NORMAL_ENV, homeDir: FAKE_HOME })).toBe(join(FAKE_HOME, ".claude"));
  });

  it("#974 验收 4① 正常模式不传参数：照本进程环境算，仍不跟继承的 CLAUDE_CONFIG_DIR", () => {
    stubProcessEnv(NORMAL_ENV);
    expect(resolveClaudeConfigDir()).toBe(join(FAKE_HOME, ".claude"));
  });

  it("#974 验收 4① 隔离模式：返回 <ORCA_HOME>/claude", () => {
    stubProcessEnv(ISOLATED_ENV);
    expect(resolveClaudeConfigDir({ env: ISOLATED_ENV, homeDir: FAKE_HOME, orcaHomeOverride: FAKE_ORCA_HOME })).toBe(
      join(FAKE_ORCA_HOME, "claude"),
    );
  });

  it("#974 验收 4① 显式覆盖参数 claudeConfigDirOverride 生效", () => {
    stubProcessEnv(NORMAL_ENV);
    expect(
      resolveClaudeConfigDir({ env: NORMAL_ENV, homeDir: FAKE_HOME, claudeConfigDirOverride: EXPLICIT_CLAUDE_CONFIG_DIR }),
    ).toBe(EXPLICIT_CLAUDE_CONFIG_DIR);
  });
});

/** 临时目录里建一个指向系统账号家目录的符号链接，返回链接路径。 */
function linkToSystemHome(): string {
  const dir = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  tempDirs.push(dir);
  const link = join(dir, "home-link");
  symlinkSync(SYS, link, "dir");
  return link;
}

describe("#974 验收 4② ORCA_ISOLATED_RUN=1 时拦下真实 Claude 设置与状态栏包装脚本", () => {
  beforeEach(() => {
    vi.stubEnv("ORCA_ISOLATED_RUN", "1");
  });

  it.each([
    { label: "<sysHome>/.claude/settings.json", file: OWNER_CLAUDE_SETTINGS },
    { label: "<sysHome>/.local/bin/orca-claude-statusline", file: OWNER_STATUSLINE_WRAPPER },
  ])("#974 验收 4② 直接写 $label 被拦", ({ file }) => {
    expect(() => {
      assertNotOwnerCopyInIsolatedRun({ files: [file] });
    }).toThrow();
  });

  it.each([
    { label: "经符号链接指向 <sysHome>/.claude/settings.json", segments: [".claude", "settings.json"] },
    { label: "经符号链接指向 <sysHome>/.local/bin/orca-claude-statusline", segments: [".local", "bin", "orca-claude-statusline"] },
  ])("#974 验收 4② $label 也被拦", ({ segments }) => {
    const viaLink = join(linkToSystemHome(), ...segments);
    expect(() => {
      assertNotOwnerCopyInIsolatedRun({ files: [viaLink] });
    }).toThrow();
  });
});
