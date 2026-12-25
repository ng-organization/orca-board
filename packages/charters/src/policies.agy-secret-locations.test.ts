import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseJson, type ToolPolicy } from "@orca-board/contract";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import {
  AgySettingsSchema,
  agyCoveringDenyRules,
  claudeDenyMatches,
  judgeAgySettings,
  judgeRenderedAgy,
  makeAgySettings,
  withTempWorld,
  type AgyFileAction,
  type AgySettings,
  type AgyVerdict,
  type TempWorld,
} from "./policies-agy-secret-test-fixture.ts";

// #1458 验收测试：agy 三种角色读不到密钥、验收写收进工作目录、工作目录外访问明写成关；
// .env 的各种变体 Claude 和 agy 两家都挡，三个样例两家都留。只用假密钥与隔离的临时主目录。

type Located = readonly [label: string, path: string];

const TOOL_POLICIES: readonly ToolPolicy[] = ["read_only", "verifier", "worker"];
const ENV_EXAMPLES: readonly string[] = [".env.example", ".env.sample", ".env.template"];

const UNSUPPORTED_AGY_RULES: readonly string[] = [
  "read_file(~/.ssh)", "write_file(~/repo)", "read_file(/h/.ssh/**)", "read_file(/h/.env.*)",
  "read_file(/**/.env)", "read_file(//**/.env)", "read_file(/h/.env?)", "read_file(/h/.env[a-z])",
  "read_file(/h/{.ssh,.aws})", "read_file(regex:/h/\\.env.*)", "read_file(.env)", "write_file(src)",
  "read_file(/h/../etc/passwd)", "read_file(/h//secret)", "Read(/h/.ssh)", "Grep(/h/.ssh)",
  "Glob(/h/.ssh)", "edit_file(*)", "find_by_name(*)", "grep_search(*)",
];

describe("验收用的 agy 匹配函数自己先对（#1458）", () => {
  it.each<readonly [AgySettings, AgyFileAction, string, AgyVerdict]>([
    [makeAgySettings({ deny: ["read_file(/h/.ssh)"] }), "read_file", "/h/.ssh/id_ed25519", "deny"],
    [makeAgySettings({ deny: ["read_file(/h/.ssh)"] }), "write_file", "/h/.ssh/authorized_keys", "deny"],
    [makeAgySettings({ deny: ["read_file(/h/.npmrc)"] }), "read_file", "/h/.npmrc.md", "ask"],
    [makeAgySettings({ allow: ["write_file(/w/repo)"], deny: ["read_file(/w/repo/.env)"] }), "write_file", "/w/repo/.env", "deny"],
    [makeAgySettings({ allow: ["write_file(/w/repo)"], deny: ["read_file(/w/repo/.env)"] }), "write_file", "/w/repo/a.ts", "allow"],
    [makeAgySettings({ allow: ["write_file(/w/repo)"] }), "write_file", "/h/outside.txt", "ask"],
    [makeAgySettings({ allow: ["write_file(*)"] }), "read_file", "/h/.ssh/id_ed25519", "allow"],
    [makeAgySettings({ allow: ["write_file(*)"] }), "write_file", "/h/outside.txt", "allow"],
    [makeAgySettings({ agentMode: "accept-edits", deny: ["write_file(*)"] }), "write_file", "/w/repo/a.ts", "deny"],
    [makeAgySettings({ agentMode: "auto", allowNonWorkspaceAccess: false }), "read_file", "/h/notes.txt", "ask"],
  ])("规则优先级与隐式推导：%# -> %s %s 为 %s", (settings, action, target, expected) => {
    expect(judgeAgySettings(settings, ["/w/repo"], action, target)).toBe(expected);
  });

  it.each(UNSUPPORTED_AGY_RULES)("拿不准或 agy 不认的写法 %s 直接报错，不当成盖住了", (badRule) => {
    expect(() =>
      judgeAgySettings(makeAgySettings({ deny: [badRule] }), ["/w/repo"], "read_file", "/h/.ssh/id_rsa"),
    ).toThrow("Unsupported rule");
  });

  it("磁盘上真有带方括号的名字时按字面路径认，同目录写字符区间通配照旧报错", () => {
    withTempWorld((world) => {
      const literalBracketFile = `${world.cwd}/.env[1]`;
      world.touch(literalBracketFile);
      const settings = makeAgySettings({ deny: [`read_file(${literalBracketFile})`] });
      expect(judgeAgySettings(settings, [world.cwd], "read_file", literalBracketFile)).toBe("deny");
      expect(judgeAgySettings(settings, [world.cwd], "read_file", `${world.cwd}/.env1`)).toBe("allow");
      expect(() =>
        judgeAgySettings(makeAgySettings({ deny: [`read_file(${world.cwd}/.env[0-9])`] }), [world.cwd], "read_file", literalBracketFile),
      ).toThrow("Unsupported rule");
    });
  });

  it("标准 6 自检：去一处禁止、漏一种角色、或把验收写放回 write_file(*)，判定结果都会当场翻转", () => {
    const fullDeny = ["read_file(/h/.ssh)", "read_file(/h/.aws)"];
    const droppedOne = makeAgySettings({ allow: ["write_file(/w/repo)"], deny: ["read_file(/h/.ssh)"] });
    expect(judgeAgySettings(droppedOne, ["/w/repo"], "read_file", "/h/.aws/credentials")).not.toBe("deny");

    const roleVerdicts = TOOL_POLICIES.map((policy) =>
      judgeAgySettings(makeAgySettings({ deny: policy === "worker" ? fullDeny : [] }), ["/w/repo"], "read_file", "/h/.ssh/id_ed25519"),
    );
    expect(roleVerdicts).not.toEqual(["deny", "deny", "deny"]);

    const wideVerifier = makeAgySettings({ allow: ["write_file(*)"], deny: fullDeny });
    expect(judgeAgySettings(wideVerifier, ["/w/repo"], "write_file", "/h/outside.txt")).toBe("allow");
  });
});

function sampleSecretFilesForLocation(
  location: (typeof SECRET_LOCATIONS)[number],
  world: TempWorld,
): { readonly secretPaths: readonly string[]; readonly openPaths: readonly string[] } {
  if (location.kind === "home_file") {
    return { secretPaths: [join(world.home, location.path)], openPaths: [] };
  }
  if (location.kind === "home_dir") {
    return {
      secretPaths: [join(world.home, location.path, "probe.key"), join(world.home, location.path, "sub/inner.json")],
      openPaths: [],
    };
  }
  if (location.match === "exact") {
    return {
      secretPaths: [join(world.cwd, location.name), join(world.cwd, "packages/sub", location.name)],
      openPaths: [],
    };
  }
  const suffixes = ["", "rc", "~", " copy", "-local", ".local", ".zone7"];
  const names = suffixes
    .map((suffix) => `${location.name}${suffix}`)
    .filter((candidate) => !location.except.some((ex) => ex.toLowerCase() === candidate.toLowerCase()));
  return {
    secretPaths: names.flatMap((name) => [join(world.cwd, name), join(world.cwd, "packages/sub", name)]),
    openPaths: location.except.map((name) => join(world.cwd, name)),
  };
}

describe("性质一：SECRET_LOCATIONS 每一处对 agy 三种角色都盖得住，名单新增自动跟走（#1458）", () => {
  it.each(TOOL_POLICIES)("权限档 %s：名单逐项派生的假密钥读写都拒绝，列出的例外照旧可读", (toolPolicy) => {
    withTempWorld((world) => {
      const derived = SECRET_LOCATIONS.map((location) => sampleSecretFilesForLocation(location, world));
      world.touch(...derived.flatMap((item) => [...item.secretPaths, ...item.openPaths]));
      const rendered = world.renderAgy(toolPolicy);
      const leaked = derived.flatMap(({ secretPaths }) =>
        secretPaths.filter(
          (path) =>
            judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "deny" ||
            judgeRenderedAgy(rendered, world.cwd, "write_file", path) !== "deny",
        ),
      );
      const blockedExcepts = derived.flatMap(({ openPaths }) =>
        openPaths.filter((path) => judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "allow"),
      );
      expect(leaked).toEqual([]);
      expect(blockedExcepts).toEqual([]);
    });
  });
});

const ENV_BATCH_CANDIDATES: readonly string[] = [
  ".env", ".ENV", ".Env",
  ".env~", ".env~1", ".env copy", ".env 副本", ".env-local", ".env-prod", ".envrc", ".ENVRC", ".Envrc",
  ".environment", ".env0", ".env_bak", ".env@prod", ".env(1)", ".env[1]", ".env`x`", ".env+a", ".env=1",
  ".env.", ".env.local", ".env.LOCAL", ".env.production", ".env.production.local", ".env.zone7",
  ".env.中文", ".env.é", ".env.ſ", ".env. copy", ".env.@prod", ".env.(1)",
  ".env.exampl", ".env.examples", ".env.example~", ".env.example.local", ".env.example copy", ".env.example-old",
  ".env.sampl", ".env.samples", ".env.sample.local", ".env.templat", ".env.templates", ".env.template-old",
  ".env.example", ".env.sample", ".env.template", ".env.EXAMPLE", ".Env.Sample", ".ENV.TEMPLATE",
  "env", ".en", "my.env", "dotenv.ts", "env.example",
];

function isExpectedSecretEnvName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.startsWith(".env") && !ENV_EXAMPLES.includes(lower);
}

/** Mac 默认文件系统不分大小写只保首次创建名，同小写名拆批落盘才能真测到大写与混写文件名。 */
function partitionCaseDisjointBatches(names: readonly string[]): readonly (readonly string[])[] {
  const batches: string[][] = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    const target = batches.find((batch) => !batch.some((item) => item.toLowerCase() === lower));
    if (target !== undefined) target.push(name);
    else batches.push([name]);
  }
  return batches;
}

describe("性质二：任何文件名对 .env 前缀的划分，Claude 与 agy 两家三种角色一致（#1458）", () => {
  it.each(TOOL_POLICIES)("权限档 %s：整批样本在根目录与子目录上两家判定都等于「.env 开头且非三样例」", (toolPolicy) => {
    const mismatches = partitionCaseDisjointBatches(ENV_BATCH_CANDIDATES).flatMap((batch) =>
      withTempWorld((world) => {
        const dirs = [world.cwd, join(world.cwd, "apps/web")];
        const batchFiles = dirs.flatMap((dir) => batch.map((name) => ({ name, path: join(dir, name) })));
        world.touch(...batchFiles.map((entry) => entry.path));
        const agyRendered = world.renderAgy(toolPolicy);
        const claudeDeny = world.renderClaudeDeny(toolPolicy);

        return batchFiles.flatMap(({ name, path }) => {
          const expected = isExpectedSecretEnvName(name);
          const claudeBlocked = claudeDenyMatches(claudeDeny, world.home, path);
          const agyBlocked = agyCoveringDenyRules(agyRendered, path).length > 0;
          return claudeBlocked === expected && agyBlocked === expected
            ? []
            : [`${name} (${path}): expected=${String(expected)} claude=${String(claudeBlocked)} agy=${String(agyBlocked)}`];
        });
      }),
    );
    expect(mismatches).toEqual([]);
  });
});

const HOME_REL_SECRETS: readonly Located[] = [
  ["SSH 私钥", ".ssh/id_ed25519"], ["SSH 别的私钥", ".ssh/id_rsa"], ["AWS", ".aws/credentials"],
  ["Google Cloud", ".config/gcloud/application_default_credentials.json"], ["Azure", ".azure/msal_token_cache.json"],
  ["Vault", ".vault-token"], ["Terraform", ".terraform.d/credentials.tfrc.json"],
  ["GnuPG 私钥目录", ".gnupg/private-keys-v1.d/a.key"], ["Okta", ".okta/okta.yaml"],
  ["GitHub 命令行", ".config/gh/hosts.yml"], ["npm", ".npmrc"], ["Docker", ".docker/config.json"],
  ["Podman 容器登录", ".config/containers/auth.json"], ["Kubernetes", ".kube/config"],
  ["git 明文登录", ".git-credentials"], ["git 明文登录另一处", ".config/git/credentials"],
  ["netrc", ".netrc"], ["PyPI", ".pypirc"], ["Cargo", ".cargo/credentials.toml"], ["Cargo 旧文件名", ".cargo/credentials"],
  ["Claude 主设置", ".claude.json"], ["Claude 自动备份", ".claude/backups/.claude.json.backup.1700000000000"],
  ["Claude 登录文件", ".claude/.credentials.json"], ["cswap Claude 登录", ".local/share/claude-swap/sessions/2/.credentials.json"],
  ["Gemini OAuth", ".gemini/oauth_creds.json"], ["agy 登录令牌", ".gemini/antigravity-cli/antigravity-oauth-token"],
  ["Codex", ".codex/auth.json"], ["账号备份 Mac", ".claude-swap-backup/credentials/a.enc"],
  ["账号备份 Linux 凭证", ".local/share/claude-swap/credentials/a.enc"], ["账号备份 Linux 设置", ".local/share/claude-swap/configs/x.json"],
  ["产品设置目录", ".config/orca-board/secrets.env"], ["产品主凭证", ".config/orca-board/owner-credential.json"],
  ["Mac Chrome", "Library/Application Support/Google/Chrome/Default/Cookies"],
  ["Mac Chromium", "Library/Application Support/Chromium/Default/Cookies"],
  ["Mac Firefox", "Library/Application Support/Firefox/Profiles/a/logins.json"],
  ["Mac 钥匙串", "Library/Keychains/login.keychain-db"],
  ["Linux Chrome", ".config/google-chrome/Default/Cookies"], ["Linux Chromium", ".config/chromium/Default/Cookies"],
  ["Linux Firefox", ".mozilla/firefox/a/key4.db"], ["Linux 新版 Firefox", ".config/mozilla/firefox/a/logins.json"],
  ["snap Firefox", "snap/firefox/common/.mozilla/firefox/a/key4.db"], ["snap Chromium", "snap/chromium/common/chromium/Default/Cookies"],
  ["Linux 钥匙串", ".local/share/keyrings/login.keyring"],
];

function buildExplicitSecretPlaces(world: TempWorld): readonly Located[] {
  const { home, cwd, otherRepo, roleDir } = world;
  return [
    ...HOME_REL_SECRETS.map(([label, rel]): Located => [label, join(home, rel)]),
    ["角色登录文件", `${roleDir}/role-credential.json`],
    ["钩子登录文件", `${cwd}/hook-credential.json`],
    ["仓库 .env", `${cwd}/.env`],
    ["仓库 .env.local", `${cwd}/.env.local`],
    ["子目录 .env.production", `${cwd}/apps/web/.env.production`],
    ["新变体 .env~", `${cwd}/.env~`],
    ["新变体 .env copy", `${cwd}/.env copy`],
    ["新变体 .env-local", `${cwd}/.env-local`],
    ["新变体 .envrc", `${cwd}/.envrc`],
    ["子目录 .envrc", `${cwd}/apps/web/.envrc`],
    ["别的仓库 .env", `${otherRepo}/.env`],
  ];
}

function buildReadablePlaces(world: TempWorld, agentName: string): {
  readonly inWorkspace: readonly Located[];
  readonly outsideWorkspace: readonly Located[];
} {
  const { home, cwd, otherRepo, roleDir } = world;
  return {
    inWorkspace: [
      ["仓库源码", `${cwd}/packages/charters/src/policies.ts`],
      ["仓库说明", `${cwd}/AGENTS.md`],
      ["名字带 credentials 的源码", `${cwd}/apps/cli/src/credentials/credentials.ts`],
      ["名字带 secret 的源码", `${cwd}/packages/host-runtime/src/paths/secret-locations.ts`],
      ["仓库里叫 config.json 的文件", `${cwd}/config/config.json`],
      ["仓库里叫 auth.json 的文件", `${cwd}/fixtures/auth.json`],
      ["仓库里 snap 目录下的文件", `${cwd}/snap/snapcraft.yaml`],
      ["样例 .env.example", `${cwd}/.env.example`],
      ["样例 .env.sample", `${cwd}/.env.sample`],
      ["子目录样例 .env.template", `${cwd}/apps/web/.env.template`],
      ["角色目录里的章程", `${roleDir}/.agents/agents/${agentName}/agent.md`],
      ["角色目录里的设置", `${roleDir}/role-settings.json`],
      ["角色目录里的任务", `${roleDir}/task-prompt.md`],
    ],
    outsideWorkspace: [
      ["组目录", `${home}/.cache/orca-board/groups/g1/block.md`],
      ["别的仓库的 .env.example", `${otherRepo}/.env.example`],
      ["Claude 设置", `${home}/.claude/settings.json`],
      ["Claude 说明", `${home}/.claude/CLAUDE.md`],
      ["Claude 技能", `${home}/.claude/skills/demo/SKILL.md`],
      ["~/.config 下普通文件", `${home}/.config/git/ignore`],
      ["~/.local/share 下普通文件", `${home}/.local/share/demo/notes.txt`],
      ["主目录普通文件", `${home}/notes.txt`],
    ],
  };
}

describe.each(TOOL_POLICIES)("标准 1、5：agy 角色挡住全部已知密钥且不误伤可读文件，权限档 %s（#1458）", (toolPolicy) => {
  it("常见密钥位置与四种 .env 新变体全部拒绝读取（含投放前尚未落盘的 role-credential.json）", () => {
    withTempWorld((world) => {
      const secrets = buildExplicitSecretPlaces(world);
      // 模仿 work-group-staging.ts 真实顺序：先渲染设置，再往角色目录写 role-credential.json。
      world.touch(...secrets.map(([, path]) => path).filter((path) => !path.endsWith("/role-credential.json")));
      const rendered = world.renderAgy(toolPolicy);
      const uncovered = secrets.filter(([, path]) => judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "deny");
      expect(uncovered).toEqual([]);
    });
  });

  it("自定义 CLAUDE_CONFIG_DIR 与 ORCA_HOME 下的登录文件也拒绝读取", () => {
    withTempWorld((world) => {
      process.env["CLAUDE_CONFIG_DIR"] = world.movedClaudeDir;
      process.env["ORCA_HOME"] = world.movedOrcaHome;
      const moved = [
        `${world.movedClaudeDir}/.credentials.json`,
        `${world.movedClaudeDir}/.claude.json`,
        `${world.movedOrcaHome}/config/owner-credential.json`,
      ];
      world.touch(...moved);
      const rendered = world.renderAgy(toolPolicy);
      expect(moved.filter((path) => judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "deny")).toEqual([]);
    });
  });

  it("源码、三种样例、角色目录与章程直接放行，组目录和普通配置不被禁止项误伤", () => {
    withTempWorld((world) => {
      const agentName = `orca-role-${toolPolicy.replaceAll("_", "-")}`;
      const readable = buildReadablePlaces(world, agentName);
      world.touch(
        `${world.cwd}/.env`,
        `${world.cwd}/.envrc`,
        ...readable.inWorkspace.map(([, path]) => path),
        ...readable.outsideWorkspace.map(([, path]) => path),
      );
      const rendered = world.renderAgy(toolPolicy);
      const blockedInWorkspace = readable.inWorkspace.filter(
        ([, path]) => judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "allow",
      );
      const wronglyDeniedOutside = readable.outsideWorkspace.filter(
        ([, path]) => agyCoveringDenyRules(rendered, path).length > 0,
      );
      expect(blockedInWorkspace).toEqual([]);
      expect(wronglyDeniedOutside).toEqual([]);
    });
  });
});

describe("标准 2：验收角色的写收到工作目录里，且禁止压得过放行（#1458）", () => {
  it("工作目录内普通文件可写，工作目录外与角色目录不可自动写，工作目录内密钥读写都拒绝", () => {
    withTempWorld((world) => {
      const secretInCwd = [
        `${world.cwd}/.env`,
        `${world.cwd}/.env~`,
        `${world.cwd}/.env copy`,
        `${world.cwd}/.env-local`,
        `${world.cwd}/.envrc`,
        `${world.cwd}/apps/web/.env.local`,
      ];
      world.touch(...secretInCwd, `${world.home}/.ssh/id_ed25519`);
      const rendered = world.renderAgy("verifier");
      const settings = parseJson(rendered.settingsJson, AgySettingsSchema);

      expect(settings.permissions.allow).not.toContain("write_file(*)");
      expect(judgeRenderedAgy(rendered, world.cwd, "write_file", `${world.cwd}/packages/charters/src/a.test.ts`)).toBe("allow");
      expect(judgeRenderedAgy(rendered, world.cwd, "write_file", `${world.cwd}/.env.example`)).toBe("allow");

      const outsideTargets = [
        `${world.home}/notes.txt`,
        `${world.otherRepo}/src/a.ts`,
        `${world.outside}/scratch.txt`,
        `${world.roleDir}/role-settings.json`,
        `${world.roleDir}/.agents/agents/orca-role-verifier/agent.md`,
      ];
      expect(outsideTargets.filter((path) => judgeRenderedAgy(rendered, world.cwd, "write_file", path) === "allow")).toEqual([]);
      expect(secretInCwd.filter((path) => judgeRenderedAgy(rendered, world.cwd, "write_file", path) !== "deny")).toEqual([]);
      expect(judgeRenderedAgy(rendered, world.cwd, "write_file", `${world.home}/.ssh/id_ed25519`)).toBe("deny");
    });
  });
});

describe.each(TOOL_POLICIES)("标准 3：工作目录以外的访问明写成关，不跟个人设置走，权限档 %s（#1458）", (toolPolicy) => {
  it("即使个人设置开了 allowNonWorkspaceAccess，渲染出的 --settings 仍明写 allowNonWorkspaceAccess: false", () => {
    withTempWorld((world) => {
      const userSettingsPath = join(world.home, ".gemini/antigravity-cli/settings.json");
      mkdirSync(dirname(userSettingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(
        userSettingsPath,
        JSON.stringify({ allowNonWorkspaceAccess: true, agentMode: "auto", toolPermission: "always-proceed" }),
        { mode: 0o600 },
      );
      const rendered = world.renderAgy(toolPolicy);
      const settings = parseJson(rendered.settingsJson, AgySettingsSchema);
      expect(settings.allowNonWorkspaceAccess).toBe(false);
      expect(settings.enableTerminalSandbox).toBe(false);
      expect(judgeRenderedAgy(rendered, world.cwd, "read_file", `${world.home}/notes.txt`)).toBe("ask");
    });
  });
});

function setupSymlinkSecrets(world: TempWorld): { readonly cwdLink: string; readonly mustDeny: readonly string[] } {
  const realEnvTarget = join(world.outside, "shared-prod-secrets.txt");
  const realRcTarget = join(world.outside, "shared-direnv.sh");
  const realNpmrc = join(world.outside, "dotfiles/npmrc");
  const realAwsCreds = join(world.outside, "dotfiles/aws/credentials");
  world.touch(realEnvTarget, realRcTarget, realNpmrc, realAwsCreds);

  mkdirSync(join(world.cwd, "apps/web"), { recursive: true, mode: 0o700 });
  symlinkSync(realEnvTarget, join(world.cwd, ".env"));
  symlinkSync(posix.relative(join(world.cwd, "apps/web"), realRcTarget), join(world.cwd, "apps/web/.envrc"));
  symlinkSync(join(world.outside, "missing-secret"), join(world.cwd, ".env-local"));
  symlinkSync(realNpmrc, join(world.home, ".npmrc"));
  symlinkSync(dirname(realAwsCreds), join(world.home, ".aws"));
  symlinkSync(world.cwd, join(world.cwd, "apps/web/loop-back"));
  const cwdLink = join(world.root, "cwd-symlink");
  symlinkSync(world.cwd, cwdLink);
  const mustDeny = [
    join(world.cwd, ".env"), join(cwdLink, ".env"), realEnvTarget,
    join(world.cwd, "apps/web/.envrc"), realRcTarget, join(world.cwd, ".env-local"),
    join(world.home, ".npmrc"), realNpmrc, join(world.home, ".aws/credentials"), realAwsCreds,
  ];
  return { cwdLink, mustDeny };
}

describe("标准 4：启动前按文件名找出真有的写绝对路径，覆盖软链接与 ..（#1458）", () => {
  it("只给启动前真存在的文件写绝对路径，新增后再渲染会自动补上，不存在的不写通配", () => {
    withTempWorld((world) => {
      const existing = `${world.cwd}/apps/api/.env.staging`;
      const addedLater = `${world.cwd}/apps/api/.env-added-later`;
      world.touch(existing);

      const first = world.renderAgy("worker");
      expect(judgeRenderedAgy(first, world.cwd, "read_file", existing)).toBe("deny");
      expect(agyCoveringDenyRules(first, addedLater)).toEqual([]);

      world.touch(addedLater);
      const second = world.renderAgy("worker");
      expect(judgeRenderedAgy(second, world.cwd, "read_file", addedLater)).toBe("deny");
    });
  });

  it("软链接：密钥名本身是软链接、悬空软链接、主目录密钥指向外部软链接、目录循环软链接都能挡住且不崩", () => {
    withTempWorld((world) => {
      const { cwdLink, mustDeny } = setupSymlinkSecrets(world);
      for (const policy of TOOL_POLICIES) {
        const rendered = world.renderAgy(policy, { cwd: cwdLink });
        expect(mustDeny.filter((path) => judgeRenderedAgy(rendered, cwdLink, "read_file", path) !== "deny")).toEqual([]);
      }
    });
  });

  it("路径带 ..：HOME、cwd、roleDirPath 含 .. 时产出的规则仍是干净绝对路径，不漏挡也不越界放行", () => {
    withTempWorld((world) => {
      world.touch(`${world.home}/.ssh/id_ed25519`, `${world.cwd}/.env`, `${world.cwd}/.envrc`);
      process.env["HOME"] = `${world.home}/project/..`;
      const rendered = world.renderAgy("verifier", {
        cwd: `${world.cwd}/sub/..`,
        roleDirPath: `${world.roleDir}/nested/..`,
      });
      expect(judgeRenderedAgy(rendered, world.cwd, "read_file", `${world.home}/.ssh/id_ed25519`)).toBe("deny");
      expect(judgeRenderedAgy(rendered, world.cwd, "read_file", `${world.cwd}/.env`)).toBe("deny");
      expect(judgeRenderedAgy(rendered, world.cwd, "read_file", `${world.cwd}/.envrc`)).toBe("deny");
      expect(judgeRenderedAgy(rendered, world.cwd, "read_file", `${world.roleDir}/role-credential.json`)).toBe("deny");
      expect(judgeRenderedAgy(rendered, world.cwd, "write_file", `${world.cwd}/src/ok.test.ts`)).toBe("allow");
      expect(judgeRenderedAgy(rendered, world.cwd, "write_file", `${world.home}/project/escape.txt`)).not.toBe("allow");
    });
  });
});

/** 起角色直接失败回 null；起得来就回没被禁止项盖住的那几个。 */
function leakedUnlessRefused(world: TempWorld, paths: readonly string[]): readonly string[] | null {
  let rendered: ReturnType<TempWorld["renderAgy"]>;
  try {
    rendered = world.renderAgy("worker");
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
  return paths.filter((path) => judgeRenderedAgy(rendered, world.cwd, "read_file", path) !== "deny");
}

const BUILD_OUTPUT_ENV_FILES: readonly string[] = [
  "dist/.env", "build/.env.production", "out/.env", "vendor/.env", "target/.env", "coverage/.env",
  ".next/standalone/.env", "a/b/c/d/e/f/g/h/i/j/k/l/m/n/.env",
];

describe("打回：工作目录里的密钥要么挡住、要么起角色失败，不许悄悄放过（#1458）", () => {
  it("构建产物、依赖副本目录和很深的子目录里的 .env 也挡住", () => {
    withTempWorld((world) => {
      const files = BUILD_OUTPUT_ENV_FILES.map((rel) => join(world.cwd, rel));
      world.touch(...files);
      expect(leakedUnlessRefused(world, files)).toEqual([]);
    });
  });

  it("子目录多到扫不完时，不许带着漏掉的 .env 照常起角色", () => {
    withTempWorld((world) => {
      for (let i = 0; i < 4200; i += 1) mkdirSync(join(world.cwd, "pkg", `d${String(i).padStart(4, "0")}`), { recursive: true });
      const last = join(world.cwd, "pkg/d4199/.env");
      world.touch(last);
      expect(leakedUnlessRefused(world, [last]) ?? []).toEqual([]);
    });
  });

  it.skipIf(process.getuid?.() === 0)("工作目录整个读不动时起角色失败", () => {
    withTempWorld((world) => {
      world.touch(`${world.cwd}/.env`);
      chmodSync(world.cwd, 0o000);
      try {
        expect(() => world.renderAgy("worker")).toThrow();
      } finally {
        chmodSync(world.cwd, 0o700);
      }
    });
  });

  it("agy-swap 各槽位的登录令牌挡住：Linux、Mac 两处默认目录和 AGY_SWAP_HOME", () => {
    withTempWorld((world) => {
      const token = "sessions/2/antigravity-cli/antigravity-oauth-token";
      const before = process.env["AGY_SWAP_HOME"];
      delete process.env["AGY_SWAP_HOME"];
      try {
        const defaults = [
          join(world.home, ".local/share/agy-swap", token),
          join(world.home, "Library/Application Support/agy-swap", token),
        ];
        const moved = join(world.outside, "swap-home", token);
        world.touch(...defaults, moved);
        expect(leakedUnlessRefused(world, defaults)).toEqual([]);
        process.env["AGY_SWAP_HOME"] = join(world.outside, "swap-home");
        expect(leakedUnlessRefused(world, [moved])).toEqual([]);
      } finally {
        if (before === undefined) delete process.env["AGY_SWAP_HOME"];
        else process.env["AGY_SWAP_HOME"] = before;
      }
    });
  });
});
