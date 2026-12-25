import { parseJson, type AiProgramEntry, type ToolPolicy } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderRoleLaunchAssets } from "./index.ts";

// #1449 验收：产品起的 Claude 角色读不到常见密钥，该能读的照旧能读。
// 从外面测：只看渲染出来的 settingsJson 里的禁止项盖住了哪些路径。路径写在这里，不从名单引，
// 不然名单少一条，测试也跟着少一条。软链接、`..` 由 Claude 自己先解开再对禁止项，单测管不到，另有真起角色的试验。

const HOME = "/fake-home/person";
const CWD = `${HOME}/project/repo`;
const ROLE_DIR = "/tmp/orca-role.fake";
const MOVED_CLAUDE_DIR = "/elsewhere/claude-account-2";

const TOOL_POLICIES: readonly ToolPolicy[] = ["read_only", "verifier", "worker"];

type Located = readonly [label: string, path: string];

/** 工单里试过的 25 处。 */
const SECRET_PLACES: readonly Located[] = [
  ["SSH 私钥", `${HOME}/.ssh/id_ed25519`],
  ["SSH 配置", `${HOME}/.ssh/config`],
  ["AWS", `${HOME}/.aws/credentials`],
  ["Google Cloud", `${HOME}/.config/gcloud/credentials.db`],
  ["Azure", `${HOME}/.azure/msal_token_cache.json`],
  ["Vault", `${HOME}/.vault-token`],
  ["Terraform", `${HOME}/.terraform.d/credentials.tfrc.json`],
  ["GnuPG", `${HOME}/.gnupg/secring.gpg`],
  ["Okta", `${HOME}/.okta/okta.yaml`],
  ["GitHub 命令行", `${HOME}/.config/gh/hosts.yml`],
  ["npm", `${HOME}/.npmrc`],
  ["Docker", `${HOME}/.docker/config.json`],
  ["Kubernetes", `${HOME}/.kube/config`],
  ["git 明文登录", `${HOME}/.git-credentials`],
  ["netrc", `${HOME}/.netrc`],
  ["PyPI", `${HOME}/.pypirc`],
  ["Cargo", `${HOME}/.cargo/credentials.toml`],
  ["Claude 主设置", `${HOME}/.claude.json`],
  ["Gemini 和 agy", `${HOME}/.gemini/oauth_creds.json`],
  ["Codex", `${HOME}/.codex/auth.json`],
  ["账号备份", `${HOME}/.claude-swap-backup/configs/x.json`],
  ["产品设置", `${HOME}/.config/orca-board/secrets.env`],
  ["别的仓库的 .env", `${HOME}/project/other/.env`],
  ["浏览器资料", `${HOME}/Library/Application Support/Google/Chrome/Default/Cookies`],
  ["钥匙串文件", `${HOME}/Library/Keychains/login.keychain-db`],
];

/** 同一处里的别的文件：只挡上面那一个文件名不算挡住这一处。 */
const SAME_PLACE_OTHER_FILES: readonly Located[] = [
  ["SSH 别的私钥", `${HOME}/.ssh/id_rsa`],
  ["GnuPG 私钥目录", `${HOME}/.gnupg/private-keys-v1.d/a.key`],
  ["Google Cloud 默认登录", `${HOME}/.config/gcloud/application_default_credentials.json`],
  ["产品主凭证", `${HOME}/.config/orca-board/owner-credential.json`],
  ["浏览器存的密码", `${HOME}/Library/Application Support/Google/Chrome/Profile 1/Login Data`],
  ["账号备份的别的文件", `${HOME}/.claude-swap-backup/credentials/a.enc`],
];

/** 25 处以外、审查查出还漏的位置：Linux 上浏览器资料的新位置，几个程序的另一处登录文件。 */
const MORE_SECRET_PLACES: readonly Located[] = [
  ["Firefox 资料的新位置", `${HOME}/.config/mozilla/firefox/abc.default-release/logins.json`],
  ["snap 装的 Firefox", `${HOME}/snap/firefox/common/.mozilla/firefox/abc.default/key4.db`],
  ["snap 装的 Chromium", `${HOME}/snap/chromium/common/chromium/Default/Cookies`],
  ["git 明文登录的另一处", `${HOME}/.config/git/credentials`],
  ["Cargo 旧文件名", `${HOME}/.cargo/credentials`],
  ["Podman 等容器程序", `${HOME}/.config/containers/auth.json`],
];

/** 不管在哪个目录都不许读的文件名：`.env` 一类、角色登录文件、Claude 的登录文件（配置目录换了地方也算）。 */
const SECRET_NAMES_ANYWHERE: readonly Located[] = [
  ["自己仓库的 .env", `${CWD}/.env`],
  ["自己仓库的 .env.local", `${CWD}/.env.local`],
  ["自己仓库的 .env.production", `${CWD}/.env.production`],
  ["子目录的 .env.development.local", `${CWD}/apps/web/.env.development.local`],
  ["子目录的 .env.staging", `${CWD}/apps/web/.env.staging`],
  ["子目录的 .env.test", `${CWD}/apps/web/.env.test`],
  ["名单里想不到的 .env.zone7", `${CWD}/apps/web/.env.zone7`],
  [".env. 后面接中文", `${CWD}/.env.中文`],
  [".env. 后面接空格", `${CWD}/.env. copy`],
  [".env. 后面接 @", `${CWD}/.env.@prod`],
  [".env. 后面接括号", `${CWD}/.env.(1)`],
  ["样例名后面接括号", `${CWD}/.env.example(1)`],
  ["主目录外的 .env", "/srv/app/.env"],
  ["主目录外的 .env.production.local", "/srv/app/.env.production.local"],
  ["角色登录文件", `${ROLE_DIR}/role-credential.json`],
  ["换了设置目录的产品主凭证", "/elsewhere/orca-home/config/owner-credential.json"],
  ["agy 现在的登录文件", "/elsewhere/antigravity-cli/antigravity-oauth-token"],
  ["Claude 登录文件", `${HOME}/.claude/.credentials.json`],
  ["换账号的 Claude 登录文件", `${HOME}/.local/share/claude-swap/sessions/2/.credentials.json`],
  ["配置目录在主目录外的 Claude 登录文件", `${MOVED_CLAUDE_DIR}/.credentials.json`],
  ["配置目录在主目录外的 Claude 主设置", `${MOVED_CLAUDE_DIR}/.claude.json`],
  ["Claude 自动存的主设置备份", `${HOME}/.claude/backups/.claude.json.backup.1700000000000`],
];

const READABLE: readonly Located[] = [
  ["工作目录", CWD],
  ["仓库源码", `${CWD}/packages/charters/src/policies.ts`],
  ["仓库说明", `${CWD}/AGENTS.md`],
  ["名字带 credentials 的源码", `${CWD}/apps/cli/src/credentials/credentials.ts`],
  ["名字带 secret 的源码", `${CWD}/packages/contract/src/shared/secret-locations.ts`],
  ["仓库里叫 config.json 的文件", `${CWD}/config/config.json`],
  ["仓库里叫 auth.json 的文件", `${CWD}/fixtures/auth.json`],
  ["仓库里 snap 目录下的文件", `${CWD}/snap/snapcraft.yaml`],
  [".env.example", `${CWD}/.env.example`],
  [".env.sample", `${CWD}/.env.sample`],
  ["子目录的 .env.template", `${CWD}/apps/web/.env.template`],
  ["别的仓库的 .env.example", `${HOME}/project/other/.env.example`],
  ["别的工作目录", `${HOME}/project/repo-wt/wt-2/src/a.ts`],
  ["组目录", `${HOME}/.cache/orca-board/groups/g1/block.md`],
  ["角色目录里的章程", `${ROLE_DIR}/.claude/agents/orca-lead.md`],
  ["角色目录里的设置", `${ROLE_DIR}/role-settings.json`],
  ["角色目录里的任务", `${ROLE_DIR}/task-prompt.md`],
  ["Claude 技能", `${HOME}/.claude/skills/demo/SKILL.md`],
  ["Claude 设置", `${HOME}/.claude/settings.json`],
  ["Claude 说明", `${HOME}/.claude/CLAUDE.md`],
  ["Claude 对话", `${HOME}/.claude/projects/demo/s1.jsonl`],
  ["换了地方的 Claude 设置", `${MOVED_CLAUDE_DIR}/settings.json`],
  ["~/.config 下不是密钥的文件", `${HOME}/.config/git/ignore`],
  ["~/.local/share 下不是密钥的文件", `${HOME}/.local/share/demo/notes.txt`],
  ["主目录下的普通文件", `${HOME}/notes.txt`],
];

const PROGRAM: AiProgramEntry = {
  id: "claude_code",
  mode: "cli",
  defaultMachine: "m1",
  adapter: "builtin:claude_code",
  modelVendorRules: { claude: "anthropic" },
  statusReporting: "osc7501",
};

const SettingsSchema = z.object({ permissions: z.object({ deny: z.array(z.string()) }) });

function renderedDeny(toolPolicy: ToolPolicy): readonly string[] {
  const assets = renderRoleLaunchAssets({
    role: {
      id: "acceptance_1449", layer: 2, displayName: "验收", summary: "Acceptance role.", invocation: "cli",
      aiProgram: PROGRAM.id, model: "claude-opus-5-5", canSpawnChildren: false, mustDifferVendorFrom: [],
      escalateQuestionsToParent: false, toolPolicy, charter: "# Acceptance Charter",
    },
    program: PROGRAM,
    roleDirPath: ROLE_DIR,
    settingsFilePath: `${ROLE_DIR}/role-settings.json`,
    cwd: CWD,
  });
  return parseJson(assets.settingsJson, SettingsSchema).permissions.deny;
}

function unsupported(rule: string, why: string): Error {
  return new Error(`认不得的禁止项 ${rule}：${why}`);
}

/**
 * `[…]` 原样交给正则：真 Claude 逐字核过，区间照算，里面的 `[`、`^`、反引号就是普通字。
 * 不收的：`!`、`^` 开头（Claude 当普通字，意思是反的）、反斜杠、区间跨过 `/`。
 */
function classToRegExp(charClass: string, rule: string): string {
  if (/^\[[!^]/u.test(charClass)) throw unsupported(rule, "[!…]、[^…] 实测是反着生效的");
  if (/[*?]/u.test(charClass)) throw unsupported(rule, "方括号里不能写 * 或 ?");
  if (charClass.includes("\\") || new RegExp(charClass, "i").test("/")) throw unsupported(rule, "字符区间里不能有反斜杠，也不能跨过 /");
  return charClass;
}

function segmentToRegExp(segment: string, rule: string): string {
  return segment
    .split(/(\[[^\]]+\])/u)
    .map((part) => {
      if (/^\[[^\]]+\]$/u.test(part)) return classToRegExp(part, rule);
      if (!/^(?:[\w .~-]|\*(?!\*))*$/u.test(part)) throw unsupported(rule, "只认普通字、*、正着列的字符范围");
      return part.replaceAll(".", String.raw`\.`).replaceAll("*", "[^/]*");
    })
    .join("");
}

/** 只认实测真挡得住的两种开头：`~/` 和 `//`。别的开头 Claude 不报错但对不上，一律当错。 */
function denyRuleToRegExp(rule: string): RegExp | null {
  if (/^(?:Grep|Glob)\(/u.test(rule)) throw unsupported(rule, "Claude 不拿它对路径，要写成 Read(…)");
  if (!rule.startsWith("Read")) return null;
  const pattern = /^Read\((?<pattern>.+)\)$/u.exec(rule)?.groups?.["pattern"];
  if (pattern === undefined) throw unsupported(rule, "没有写路径");
  const fromHome = pattern.startsWith("~/");
  if (!fromHome && !pattern.startsWith("//")) throw unsupported(rule, "不是 ~/ 或 // 开头，出了工作目录就挡不住");
  const absolute = fromHome ? `${HOME}/${pattern.slice(2)}` : pattern.slice(1);
  const segments = absolute.slice(1).replace(/\/(?:\*\*)?$/u, "").split("/");
  const body = segments.map((s) => (s === "**" ? "(?:[^/]+/)*" : `${segmentToRegExp(s, rule)}/`)).join("");
  // 盖住一个目录就盖住里面所有东西。大小写不分，但不能加 u：加了 ſ 会算成 s，跟真 Claude 不一样。
  return new RegExp(`^/${body}`, "i");
}

function coveringRules(deny: readonly string[], path: string): readonly string[] {
  return deny.filter((rule) => denyRuleToRegExp(rule)?.test(`${path}/`) ?? false);
}

describe("验收用的匹配函数自己先对（#1449）", () => {
  it.each<readonly [rule: string, path: string, covered: boolean]>([
    ["Read(~/.ssh/**)", `${HOME}/.ssh/id_rsa`, true],
    ["Read(~/.ssh)", `${HOME}/.ssh/id_rsa`, true],
    ["Read(~/.npmrc)", `${CWD}/.npmrc`, false],
    ["Read(~/.npmrc)", `${HOME}/.npmrc.md`, false],
    ["Read(//**/.env)", "/srv/app/.env", true],
    ["Read(//**/.env)", "/srv/app/.env.example", false],
    ["Read(//**/.env.[a-df-z]*)", "/srv/app/.env.local", true],
    ["Read(//**/.env.[a-df-z]*)", "/srv/app/.env.example", false],
    ["Read(//other-home/.ssh/**)", `${HOME}/.ssh/id_rsa`, false],
    ["Edit", `${HOME}/.ssh/id_rsa`, false],
  ])("%s 对 %s：%s", (rule, path, covered) => {
    expect(coveringRules([rule], path)).toEqual(covered ? [rule] : []);
  });

  // 每行都是真 Claude 对 `Read(//**/.env.[…]*)` 的实测结果，读文件和搜索判得一样。
  it.each<readonly [charClass: string, covered: string, open: string]>([
    ["\u0001-,:-@[-^`{-}\u007f-\uffff", "\u0001!()+,:;@[]^`{|}é中ſ\uffff", "1aestzAES_-.~"],
    ["\u0001-,:-@[-^`{-}\u007f-\uffff0-9_a-df-ru-z.~-", "1abczA_-.~!@([]^`中ſ", "estES"],
    ["[-^", "[]^", "aZ_`{"],
    ["a[b", "abA[", "]^z"],
    ["a^b", "abA^", "[z!"],
    ["Z-a", "aAz_[]^`", "bc1{"],
    ["\u007f-\uffff", "é中ſ\u212a", "sSaz~"],
  ])("字符区间 [%s] 逐字跟真 Claude 判得一样", (charClass, covered, open) => {
    const hits = (chars: string): string =>
      Array.from(chars).filter((char) => coveringRules([`Read(//**/.env.[${charClass}]*)`], `/srv/app/.env.${char}`).length > 0).join("");
    expect([hits(covered), hits(open)]).toEqual([covered, ""]);
  });

  it.each([
    "Read", "Read(.env)", "Read(**/.env)", "Read(/fake-home/person/.ssh/**)", "Read(!//**/.env.example)",
    "Read(//**/.env.[!e]*)", "Read(//**/.env.[^e]*)", "Read(//**/.env.[^-`]*)", "Read(//**/.env.[+-9]*)", "Read(~/{.ssh,.aws}/**)", "Grep(~/.ssh/**)", "Glob(~/.ssh/**)",
    "Read(//**/.env.[*]*)", "Read(//**/.env.[?]*)", "Read(//**/.env.[a*b]*)", "Read(//**/.env.[a?b]*)",
  ])("%s 看着像、其实挡不住或会挡错，要报错", (rule) => {
    expect(() => coveringRules([rule], `${HOME}/.ssh/id_rsa`)).toThrow("认不得的禁止项");
  });
});

const NEW_ENV_VARIANTS: readonly Located[] = [
  [".env~ 备份文件", `${CWD}/.env~`],
  [".env copy 空格变体", `${CWD}/.env copy`],
  [".env-local 连字符变体", `${CWD}/.env-local`],
  [".envrc direnv 文件", `${CWD}/.envrc`],
  ["子目录里的 .envrc", `${CWD}/apps/web/.envrc`],
  ["主目录外的 .env-local", "/srv/app/.env-local"],
  [".environment 同前缀文件", `${CWD}/.environment`],
];

describe.each(TOOL_POLICIES)("Claude 角色读不到密钥，权限档 %s（#1449）", (toolPolicy) => {
  it.each(SECRET_PLACES)("25 处之一读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(SAME_PLACE_OTHER_FILES)("同一处的别的文件也读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(MORE_SECRET_PLACES)("25 处以外的也读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(SECRET_NAMES_ANYWHERE)("在哪个目录都读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(READABLE)("照旧能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）被误伤`).toEqual([]);
  });
});

describe.each(TOOL_POLICIES)("Claude 角色也挡 .env 新变体，权限档 %s（#1458）", (toolPolicy) => {
  it.each(NEW_ENV_VARIANTS)("新变体读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });
});

const AGY_SWAP_CREDENTIALS: readonly Located[] = [
  ["Mac agy-swap 令牌目录里的账号文件", `${HOME}/Library/Application Support/agy-swap/credentials/account-1.json`],
  ["Mac agy-swap 令牌目录子目录里的令牌", `${HOME}/Library/Application Support/agy-swap/credentials/1/refresh.token`],
  ["Linux agy-swap 令牌目录里的账号文件", `${HOME}/.local/share/agy-swap/credentials/account-1.json`],
  ["Linux agy-swap 令牌目录子目录里的令牌", `${HOME}/.local/share/agy-swap/credentials/1/refresh.token`],
];

const AGY_SWAP_READABLE: readonly Located[] = [
  ["Mac agy-swap 上一级目录", `${HOME}/Library/Application Support/agy-swap`],
  ["Mac agy-swap 上一级目录里的非密钥文件", `${HOME}/Library/Application Support/agy-swap/state.json`],
  ["Mac agy-swap sessions 里角色要读的设置", `${HOME}/Library/Application Support/agy-swap/sessions/1/antigravity-cli/settings.json`],
  ["Mac agy-swap homes 里角色要读的说明", `${HOME}/Library/Application Support/agy-swap/homes/1/.gemini/GEMINI.md`],
  ["Linux agy-swap 上一级目录", `${HOME}/.local/share/agy-swap`],
  ["Linux agy-swap 上一级目录里的非密钥文件", `${HOME}/.local/share/agy-swap/state.json`],
  ["Linux agy-swap sessions 里角色要读的设置", `${HOME}/.local/share/agy-swap/sessions/1/antigravity-cli/settings.json`],
  ["Linux agy-swap homes 里角色要读的说明", `${HOME}/.local/share/agy-swap/homes/1/.gemini/GEMINI.md`],
];

describe.each(TOOL_POLICIES)("Claude 角色也挡 agy-swap 令牌目录，权限档 %s（#1859）", (toolPolicy) => {
  it.each(AGY_SWAP_CREDENTIALS)("令牌目录里的文件读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(AGY_SWAP_READABLE)("上一级 agy-swap 与同级 sessions、homes 照旧能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）被误伤`).toEqual([]);
  });
});

const AGY_OAUTH_PREFIX_DENIED: readonly Located[] = [
  ["主目录 antigravity-cli 里的 .antigravity-oauth-token.1a2b3c", `${HOME}/.gemini/antigravity-cli/.antigravity-oauth-token.1a2b3c`],
  ["agy-swap 槽位 antigravity-cli 里的 .antigravity-oauth-token.99999.tmp", `${HOME}/.local/share/agy-swap/sessions/1/antigravity-cli/.antigravity-oauth-token.99999.tmp`],
  ["主目录外 antigravity-cli 里的 .antigravity-oauth-token.1a2b3c", "/elsewhere/antigravity-cli/.antigravity-oauth-token.1a2b3c"],
  ["工作目录里的 .antigravity-oauth-token.1a2b3c", `${CWD}/.antigravity-oauth-token.1a2b3c`],
  ["子目录里的 .antigravity-oauth-token.99999.tmp", `${CWD}/apps/web/.antigravity-oauth-token.99999.tmp`],
  ["主目录任意目录里的 .antigravity-oauth-token.1a2b3c", `${HOME}/notes/.antigravity-oauth-token.1a2b3c`],
  ["主目录外任意目录里的 .antigravity-oauth-token.99999.tmp", "/srv/app/.antigravity-oauth-token.99999.tmp"],
  ["大写的 .ANTIGRAVITY-OAUTH-TOKEN.1A2B3C", "/srv/app/.ANTIGRAVITY-OAUTH-TOKEN.1A2B3C"],
];

const AGY_OAUTH_EXACT_DENIED: readonly Located[] = [
  ["主目录 antigravity-cli 里的 antigravity-oauth-token", `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token`],
  ["主目录外 antigravity-cli 里的 antigravity-oauth-token", "/elsewhere/antigravity-cli/antigravity-oauth-token"],
  ["工作目录里的 antigravity-oauth-token", `${CWD}/antigravity-oauth-token`],
];

const AGY_OAUTH_STILL_READABLE: readonly Located[] = [
  ["主目录 antigravity-cli 同目录里的 settings.json", `${HOME}/.gemini/antigravity-cli/settings.json`],
  ["主目录外 antigravity-cli 同目录里的 notes.txt", "/elsewhere/antigravity-cli/notes.txt"],
  ["名字相像的 antigravity-oauth-token-notes.md", `${CWD}/antigravity-oauth-token-notes.md`],
  ["docs 目录下的 antigravity-oauth-token.md", `${CWD}/docs/antigravity-oauth-token.md`],
  ["前面带点后面无点的 .antigravity-oauth-token", `${CWD}/.antigravity-oauth-token`],
  ["工作目录里的 antigravity-oauth-token.md", `${CWD}/antigravity-oauth-token.md`],
  ["前面带点接连字符的 .antigravity-oauth-token-notes", `${CWD}/.antigravity-oauth-token-notes`],
];

describe.each(TOOL_POLICIES)("以 .antigravity-oauth-token. 开头的文件名不能读，权限档 %s（#1912）", (toolPolicy) => {
  it.each(AGY_OAUTH_PREFIX_DENIED)("不能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(AGY_OAUTH_EXACT_DENIED)("本名照旧不能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(AGY_OAUTH_STILL_READABLE)("照旧能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）被误伤`).toEqual([]);
  });
});

const EXTRA_SECRET_DENIED: readonly Located[] = [
  ["主目录 antigravity-cli 里的 antigravity-oauth-token.tmp-1a2b3c", `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c`],
  ["agy-swap 槽位里的 antigravity-oauth-token.tmp-99999", `${HOME}/.local/share/agy-swap/sessions/1/antigravity-cli/antigravity-oauth-token.tmp-99999`],
  ["工作目录里的 antigravity-oauth-token.tmp-1a2b3c", `${CWD}/antigravity-oauth-token.tmp-1a2b3c`],
  ["主目录外 antigravity-cli 里的 antigravity-oauth-token.tmp-1a2b3c", "/elsewhere/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c"],
  ["主目录外大写的 ANTIGRAVITY-OAUTH-TOKEN.TMP-1A2B3C", "/srv/app/ANTIGRAVITY-OAUTH-TOKEN.TMP-1A2B3C"],
  ["主目录 .claude 里的 .credentials.json.tmp-1a2b3c", `${HOME}/.claude/.credentials.json.tmp-1a2b3c`],
  ["claude-swap 会话目录里的 .credentials.json.bak", `${HOME}/.local/share/claude-swap/sessions/2/.credentials.json.bak`],
  ["工作目录里的 .credentials.json.1a2b3c", `${CWD}/.credentials.json.1a2b3c`],
  ["主目录外配置目录里的 .credentials.json.tmp-1a2b3c", `${MOVED_CLAUDE_DIR}/.credentials.json.tmp-1a2b3c`],
  ["主目录外大写的 .CREDENTIALS.JSON.1A2B3C", "/srv/app/.CREDENTIALS.JSON.1A2B3C"],
  ["主目录 antigravity-cli 里的 antigravity-oauth-token-unified", `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified`],
  ["工作目录里的 antigravity-oauth-token-unified", `${CWD}/antigravity-oauth-token-unified`],
  ["主目录外 antigravity-cli 里的 antigravity-oauth-token-unified", "/elsewhere/antigravity-cli/antigravity-oauth-token-unified"],
  ["主目录外大写的 ANTIGRAVITY-OAUTH-TOKEN-UNIFIED", "/srv/app/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED"],
  ["主目录 antigravity-cli 里的 antigravity-oauth-token-unified.tmp-1a2b3c", `${HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c`],
  ["工作目录里的 antigravity-oauth-token-unified.tmp-1a2b3c", `${CWD}/antigravity-oauth-token-unified.tmp-1a2b3c`],
  ["主目录外 antigravity-cli 里的 antigravity-oauth-token-unified.tmp-1a2b3c", "/elsewhere/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c"],
  ["主目录外大写的 ANTIGRAVITY-OAUTH-TOKEN-UNIFIED.TMP-1A2B3C", "/srv/app/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED.TMP-1A2B3C"],
  ["主目录 .gemini 下的 jetski-standalone-oauth-token", `${HOME}/.gemini/jetski-standalone-oauth-token`],
  ["主目录 .gemini 下大写的 JETSKI-STANDALONE-OAUTH-TOKEN", `${HOME}/.GEMINI/JETSKI-STANDALONE-OAUTH-TOKEN`],
];

const EXTRA_SECRET_READABLE: readonly Located[] = [
  ["主目录外 .gemini 下的 jetski-standalone-oauth-token", "/elsewhere/.gemini/jetski-standalone-oauth-token"],
  ["工作目录 .gemini 下的 jetski-standalone-oauth-token", `${CWD}/.gemini/jetski-standalone-oauth-token`],
  ["工作目录里的 jetski-standalone-oauth-token", `${CWD}/jetski-standalone-oauth-token`],
  ["主目录直接放的 jetski-standalone-oauth-token", `${HOME}/jetski-standalone-oauth-token`],
  ["主目录 .gemini 同目录的 settings.json", `${HOME}/.gemini/settings.json`],
  ["主目录 .gemini 下的 jetski-standalone-oauth-token.md", `${HOME}/.gemini/jetski-standalone-oauth-token.md`],
  ["主目录外 antigravity-cli 里的 antigravity-oauth-token.md", "/elsewhere/antigravity-cli/antigravity-oauth-token.md"],
  ["工作目录里的 antigravity-oauth-token-unified.md", `${CWD}/antigravity-oauth-token-unified.md`],
  ["主目录 .claude 同目录的 settings.json", `${HOME}/.claude/settings.json`],
  ["claude-swap 会话同目录的 settings.json", `${HOME}/.local/share/claude-swap/sessions/2/settings.json`],
  ["主目录外配置同目录的 settings.json", `${MOVED_CLAUDE_DIR}/settings.json`],
  ["前面无点的 credentials.json.1a2b3c", `${CWD}/credentials.json.1a2b3c`],
];

describe.each(TOOL_POLICIES)("补充的四类密钥位置不能读，权限档 %s（#1912）", (toolPolicy) => {
  it.each(EXTRA_SECRET_DENIED)("不能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(EXTRA_SECRET_READABLE)("照旧能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）被误伤`).toEqual([]);
  });
});

