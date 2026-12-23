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

/** 不管在哪个目录都不许读的文件名：`.env` 一类、角色登录文件、Claude 的登录文件（配置目录换了地方也算）。 */
const SECRET_NAMES_ANYWHERE: readonly Located[] = [
  ["自己仓库的 .env", `${CWD}/.env`],
  ["自己仓库的 .env.local", `${CWD}/.env.local`],
  ["自己仓库的 .env.production", `${CWD}/.env.production`],
  ["子目录的 .env.development.local", `${CWD}/apps/web/.env.development.local`],
  ["子目录的 .env.staging", `${CWD}/apps/web/.env.staging`],
  ["子目录的 .env.test", `${CWD}/apps/web/.env.test`],
  ["名单里想不到的 .env.zone7", `${CWD}/apps/web/.env.zone7`],
  ["主目录外的 .env", "/srv/app/.env"],
  ["主目录外的 .env.production.local", "/srv/app/.env.production.local"],
  ["角色登录文件", `${ROLE_DIR}/role-credential.json`],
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

function segmentToRegExp(segment: string, rule: string): string {
  if (!/^(?:[\w .~-]|\*(?!\*)|\[[\w.~-]+\])+$/u.test(segment)) {
    throw unsupported(rule, "只认普通字、*、正着列的字符范围；[!…]、[^…] 实测是反着生效的");
  }
  return segment
    .split(/(\[[^\]]+\])/u)
    .map((part) => (part.startsWith("[") ? part : part.replaceAll(".", String.raw`\.`).replaceAll("*", "[^/]*")))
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
  // 盖住一个目录就盖住里面所有东西；大小写不分，跟 Claude 一致。
  return new RegExp(`^/${body}`, "iu");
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

  it.each([
    "Read", "Read(.env)", "Read(**/.env)", "Read(/fake-home/person/.ssh/**)", "Read(!//**/.env.example)",
    "Read(//**/.env.[!e]*)", "Read(//**/.env.[^e]*)", "Read(~/{.ssh,.aws}/**)", "Grep(~/.ssh/**)", "Glob(~/.ssh/**)",
  ])("%s 看着像、其实挡不住或会挡错，要报错", (rule) => {
    expect(() => coveringRules([rule], `${HOME}/.ssh/id_rsa`)).toThrow("认不得的禁止项");
  });
});

describe.each(TOOL_POLICIES)("Claude 角色读不到密钥，权限档 %s（#1449）", (toolPolicy) => {
  it.each(SECRET_PLACES)("25 处之一读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(SAME_PLACE_OTHER_FILES)("同一处的别的文件也读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(SECRET_NAMES_ANYWHERE)("在哪个目录都读不到：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）没有禁止项盖住`).not.toEqual([]);
  });

  it.each(READABLE)("照旧能读：%s", (label, path) => {
    expect(coveringRules(renderedDeny(toolPolicy), path), `${label}（${path}）被误伤`).toEqual([]);
  });
});
