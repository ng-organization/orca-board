import { describe, expect, it } from "vitest";
import { SECRET_LOCATIONS } from "./secret-locations.ts";

const HOME_PATHS = SECRET_LOCATIONS.flatMap((l) => (l.kind === "file_name" ? [] : [l.path]));
const NAMED = SECRET_LOCATIONS.flatMap((l) => (l.kind === "file_name" ? [l] : []));

describe("密钥位置名单（#1449）", () => {
  it.each([
    ["Linux 的 Chrome", ".config/google-chrome"],
    ["Linux 的 Chromium", ".config/chromium"],
    ["Linux 的 Firefox", ".mozilla"],
    ["Linux 新版 Firefox", ".config/mozilla"],
    ["snap 装的 Firefox", "snap/firefox"],
    ["snap 装的 Chromium", "snap/chromium"],
    ["Linux 的钥匙串", ".local/share/keyrings"],
    ["Linux 的账号备份：登录", ".local/share/claude-swap/credentials"],
    ["Linux 的账号备份：设置", ".local/share/claude-swap/configs"],
    ["Mac 的 Chromium", "Library/Application Support/Chromium"],
    ["Mac 的 Firefox", "Library/Application Support/Firefox"],
  ])("%s 整个目录都算", (label, path) => {
    expect(SECRET_LOCATIONS, `${label}不在名单里`).toContainEqual({ kind: "home_dir", path });
  });

  it.each([
    ["git 明文登录的另一处", ".config/git/credentials"],
    ["Cargo 登录的旧文件名", ".cargo/credentials"],
    ["容器仓库登录", ".config/containers/auth.json"],
  ])("%s 这一个文件算", (label, path) => {
    expect(SECRET_LOCATIONS, `${label}不在名单里`).toContainEqual({ kind: "home_file", path });
  });

  it.each([
    ["钩子的登录文件", "hook-credential.json"],
    ["产品主凭证", "owner-credential.json"],
    ["agy 的登录文件", "antigravity-oauth-token"],
  ])("%s在哪个目录都算", (label, name) => {
    expect(SECRET_LOCATIONS, `${label}不在名单里`).toContainEqual({ kind: "file_name", name, match: "exact", except: [] });
  });

  it("路径都相对主目录：头尾不带斜杠，不带 ~、.. 和通配符", () => {
    const malformed = HOME_PATHS.filter((path) => /^[/~]|\/$|\/\/|(?:^|\/)\.\.(?:\/|$)|[*?[\]{}!]/u.test(path));
    expect(malformed).toEqual([]);
  });

  it("文件名里没有斜杠和通配符，例外都以那个前缀开头", () => {
    expect(NAMED.filter((l) => /[/*?[\]{}!]/u.test(l.name))).toEqual([]);
    expect(NAMED.filter((l) => l.except.some((name) => !name.startsWith(l.name)))).toEqual([]);
  });

  it("同一处不写两遍，大小写不同也算同一处", () => {
    const keys = SECRET_LOCATIONS.map((l) => (l.kind === "file_name" ? `${l.match}:${l.name}` : l.path).toLowerCase());
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each([".claude", ".config", ".local", ".local/share", ".local/share/claude-swap", ".cache", "Library"])(
    "不把 ~/%s 整个关掉",
    (path) => {
      expect(HOME_PATHS).not.toContain(path);
    },
  );
});

describe("密钥位置名单合并 .env 前缀（#1458）", () => {
  it("以 .env 开头的并成一条前缀规则，只留三个样例", () => {
    const envEntries = NAMED.filter((l) => l.name.startsWith(".env"));
    expect(envEntries).toEqual([
      {
        kind: "file_name",
        name: ".env",
        match: "prefix",
        except: [".env.example", ".env.sample", ".env.template"],
      },
    ]);
  });
});

describe("密钥位置名单补上 agy-swap 令牌目录（#1859）", () => {
  it.each([
    ["Mac 的 agy-swap 账号令牌", "Library/Application Support/agy-swap/credentials"],
    ["Linux 的 agy-swap 账号令牌", ".local/share/agy-swap/credentials"],
  ])("%s 整个目录都算", (label, path) => {
    expect(SECRET_LOCATIONS, `${label}不在名单里`).toContainEqual({ kind: "home_dir", path });
  });

  it.each([
    "Library/Application Support",
    "Library/Application Support/agy-swap",
    "Library/Application Support/agy-swap/sessions",
    "Library/Application Support/agy-swap/homes",
    ".local/share/agy-swap",
    ".local/share/agy-swap/sessions",
    ".local/share/agy-swap/homes",
  ])("不把 ~/%s 整个关掉", (path) => {
    expect(HOME_PATHS).not.toContain(path);
  });
});

const FAKE_HOME = "/fake-home/person";

function listedInSecrets(fullPath: string): boolean {
  const lower = fullPath.toLowerCase();
  const prefix = `${FAKE_HOME.toLowerCase()}/`;
  const rel = lower.startsWith(prefix) ? lower.slice(prefix.length) : null;
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  return SECRET_LOCATIONS.some((item) => {
    if (item.kind === "home_file") return rel === item.path.toLowerCase();
    if (item.kind === "home_dir") return rel === item.path.toLowerCase() || (rel?.startsWith(`${item.path.toLowerCase()}/`) ?? false);
    if (item.except.some((ex) => ex.toLowerCase() === base)) return false;
    const target = item.name.toLowerCase();
    return item.match === "exact" ? base === target : base.startsWith(target);
  });
}

describe("密钥位置名单包含 .antigravity-oauth-token. 前缀（#1912）", () => {
  it("以 .antigravity-oauth-token. 开头的文件名在哪个目录都算", () => {
    expect(SECRET_LOCATIONS).toContainEqual({
      kind: "file_name",
      name: ".antigravity-oauth-token.",
      match: "prefix",
      except: [],
    });
  });

  it.each([
    `${FAKE_HOME}/.gemini/antigravity-cli/.antigravity-oauth-token.1a2b3c`,
    `${FAKE_HOME}/.local/share/agy-swap/sessions/1/antigravity-cli/.antigravity-oauth-token.99999.tmp`,
    "/elsewhere/antigravity-cli/.antigravity-oauth-token.1a2b3c",
    `${FAKE_HOME}/project/repo/.antigravity-oauth-token.99999.tmp`,
    "/srv/work/.antigravity-oauth-token.1a2b3c",
    "/srv/work/.antigravity-oauth-token.",
    "/srv/work/.ANTIGRAVITY-OAUTH-TOKEN.1A2B3C",
  ])("在名单里：%s", (fullPath) => {
    expect(listedInSecrets(fullPath)).toBe(true);
  });

  it.each([
    `${FAKE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token",
  ])("本名 antigravity-oauth-token 照旧在名单里：%s", (fullPath) => {
    expect(listedInSecrets(fullPath)).toBe(true);
  });

  it.each([
    `${FAKE_HOME}/.gemini/antigravity-cli/settings.json`,
    "/elsewhere/antigravity-cli/notes.txt",
    `${FAKE_HOME}/project/repo/antigravity-oauth-token-notes.md`,
    `${FAKE_HOME}/project/repo/docs/antigravity-oauth-token.md`,
    `${FAKE_HOME}/project/repo/.antigravity-oauth-token`,
    `${FAKE_HOME}/project/repo/antigravity-oauth-token.md`,
    `${FAKE_HOME}/project/repo/.antigravity-oauth-token-notes`,
  ])("不在名单里：%s", (fullPath) => {
    expect(listedInSecrets(fullPath)).toBe(false);
  });
});

describe("密钥位置名单补充四类令牌与登录文件（#1912）", () => {
  it.each([
    ["以 antigravity-oauth-token.tmp- 开头的文件名", { kind: "file_name", name: "antigravity-oauth-token.tmp-", match: "prefix", except: [] }],
    ["以 .credentials.json. 开头的文件名", { kind: "file_name", name: ".credentials.json.", match: "prefix", except: [] }],
    ["正好叫 antigravity-oauth-token-unified 的文件名", { kind: "file_name", name: "antigravity-oauth-token-unified", match: "exact", except: [] }],
    ["以 antigravity-oauth-token-unified.tmp- 开头的文件名", { kind: "file_name", name: "antigravity-oauth-token-unified.tmp-", match: "prefix", except: [] }],
    ["主目录下 .gemini/jetski-standalone-oauth-token 这一个文件", { kind: "home_file", path: ".gemini/jetski-standalone-oauth-token" }],
  ] as const)("名单包含%s", (label, expected) => {
    expect(SECRET_LOCATIONS, `${label}不在名单里`).toContainEqual(expected);
  });

  it.each([
    `${FAKE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c`,
    `${FAKE_HOME}/project/repo/antigravity-oauth-token.tmp-9f8e7d`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN.TMP-1A2B3C",
    `${FAKE_HOME}/.claude/.credentials.json.1a2b3c`,
    `${FAKE_HOME}/project/repo/.credentials.json.bak`,
    "/elsewhere/claude-dir/.credentials.json.tmp-1a2b3c",
    "/srv/work/.CREDENTIALS.JSON.1A2B3C",
    `${FAKE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
    `${FAKE_HOME}/project/repo/antigravity-oauth-token-unified`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token-unified",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED",
    `${FAKE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c`,
    `${FAKE_HOME}/project/repo/antigravity-oauth-token-unified.tmp-9f8e7d`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED.TMP-1A2B3C",
    `${FAKE_HOME}/.gemini/jetski-standalone-oauth-token`,
    `${FAKE_HOME}/.GEMINI/JETSKI-STANDALONE-OAUTH-TOKEN`,
  ])("在名单里：%s", (fullPath) => {
    expect(listedInSecrets(fullPath)).toBe(true);
  });

  it.each([
    "/elsewhere/.gemini/jetski-standalone-oauth-token",
    `${FAKE_HOME}/project/repo/.gemini/jetski-standalone-oauth-token`,
    `${FAKE_HOME}/project/repo/jetski-standalone-oauth-token`,
    `${FAKE_HOME}/jetski-standalone-oauth-token`,
    `${FAKE_HOME}/.gemini/jetski-standalone-oauth-token.md`,
    `${FAKE_HOME}/.gemini/settings.json`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token.md",
    `${FAKE_HOME}/project/repo/antigravity-oauth-token-unified.md`,
    `${FAKE_HOME}/.claude/settings.json`,
    "/elsewhere/claude-dir/settings.json",
    `${FAKE_HOME}/project/repo/credentials.json.1a2b3c`,
  ])("不在名单里：%s", (fullPath) => {
    expect(listedInSecrets(fullPath)).toBe(false);
  });
});

