// #825 验收预写：AC5（findOwnerCopyCollisions 拦截扩面）。
// 交办人那份一律按系统账号家目录算（userInfo），不看 HOME 变量，跟 owner-copy.test.ts 同一个算法；
// 交办人的默认安装根是 ~/.local/share/orca-board，upgrade-state.json 在 ~/.local/state/orca-board 下。
// 纯路径判断：只在临时目录里建一个隔离用的 ORCA_HOME，不读写交办人那份的任何文件。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OwnerCopyCollisionError,
  assertNotOwnerCopyInIsolatedRun,
  canonicalizePath,
  findOwnerCopyCollisions,
  type OwnerCopyCheckInput,
} from "../index.ts";

const SYS = userInfo().homedir;
const OWNER_BIN = join(SYS, ".local", "bin");
const OWNER_INSTALL_ROOT = join(SYS, ".local", "share", "orca-board");
const OWNER_STATE_DIR = join(SYS, ".local", "state", "orca-board");
const OWNER_CONFIG_DIR = join(SYS, ".config", "orca-board");

interface Target {
  readonly label: string;
  readonly kind: "dirs" | "files";
  readonly owner: string;
  readonly isolated: (orcaHome: string) => string;
}

const TARGETS: readonly Target[] = [
  { label: "默认启动器 ~/.local/bin/orca", kind: "files", owner: join(OWNER_BIN, "orca"), isolated: (h) => join(h, "bin", "orca") },
  { label: "替身目标 ~/.local/bin/git", kind: "files", owner: join(OWNER_BIN, "git"), isolated: (h) => join(h, "bin", "git") },
  { label: "替身目标 ~/.local/bin/gh", kind: "files", owner: join(OWNER_BIN, "gh"), isolated: (h) => join(h, "bin", "gh") },
  {
    label: "替身目录 orca-board-shims",
    kind: "dirs",
    owner: join(SYS, ".local", "share", "orca-board-shims"),
    isolated: (h) => join(h, "shims"),
  },
  { label: "默认安装根下的 current", kind: "dirs", owner: join(OWNER_INSTALL_ROOT, "current"), isolated: (h) => join(h, "install", "current") },
  { label: "默认安装根下的 versions/", kind: "dirs", owner: join(OWNER_INSTALL_ROOT, "versions"), isolated: (h) => join(h, "install", "versions") },
  {
    label: "默认安装根下的 install-receipt.json",
    kind: "files",
    owner: join(OWNER_INSTALL_ROOT, "install-receipt.json"),
    isolated: (h) => join(h, "install", "install-receipt.json"),
  },
  {
    label: "默认安装根下的 upgrade.lock",
    kind: "files",
    owner: join(OWNER_INSTALL_ROOT, "upgrade.lock"),
    isolated: (h) => join(h, "install", "upgrade.lock"),
  },
  {
    label: "upgrade-state.json",
    kind: "files",
    owner: join(OWNER_STATE_DIR, "upgrade-state.json"),
    isolated: (h) => join(h, "state", "upgrade-state.json"),
  },
  {
    label: "私有规则 gitleaks-private.toml",
    kind: "files",
    owner: join(OWNER_CONFIG_DIR, "gitleaks-private.toml"),
    isolated: (h) => join(h, "config", "gitleaks-private.toml"),
  },
  {
    label: "排除清单 owner-quote-exclude.txt",
    kind: "files",
    owner: join(OWNER_CONFIG_DIR, "owner-quote-exclude.txt"),
    isolated: (h) => join(h, "config", "owner-quote-exclude.txt"),
  },
];

let orcaHome = "";

beforeEach(() => {
  orcaHome = realpathSync(mkdtempSync(join(tmpdir(), "orca-825-owner-copy-")));
  vi.stubEnv("ORCA_ISOLATED_RUN", "1");
  vi.stubEnv("ORCA_HOME", orcaHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(orcaHome, { recursive: true, force: true });
});

function inputFor(kind: Target["kind"], path: string): OwnerCopyCheckInput {
  return kind === "dirs" ? { dirs: [path] } : { files: [path] };
}

describe("#825 AC5 findOwnerCopyCollisions 拦截扩面", () => {
  it.each(TARGETS)("#825 AC5 隔离模式下输入触及交办人的 $label 时被准确拦下并报错", ({ kind, owner }) => {
    const input = inputFor(kind, owner);
    const collisions = findOwnerCopyCollisions(input);
    const mentions = [owner, canonicalizePath(owner)];
    expect(collisions.length).toBeGreaterThan(0);
    expect(collisions.some((c) => mentions.some((m) => c.target === m || c.message.includes(m)))).toBe(true);
    expect(() => {
      assertNotOwnerCopyInIsolatedRun(input);
    }).toThrow(OwnerCopyCollisionError);
  });

  it.each(TARGETS)("#825 AC5 指向临时 ORCA_HOME 下对应的 $label 位置时放行", ({ kind, isolated }) => {
    const input = inputFor(kind, isolated(orcaHome));
    expect(findOwnerCopyCollisions(input)).toEqual([]);
    expect(() => {
      assertNotOwnerCopyInIsolatedRun(input);
    }).not.toThrow();
  });

  it("#825 AC5 临时 ORCA_HOME 下的全部对应位置一起交给判断时零冲突", () => {
    const dirs = TARGETS.filter((t) => t.kind === "dirs").map((t) => t.isolated(orcaHome));
    const files = TARGETS.filter((t) => t.kind === "files").map((t) => t.isolated(orcaHome));
    expect(findOwnerCopyCollisions({ dirs, files })).toEqual([]);
  });
});
