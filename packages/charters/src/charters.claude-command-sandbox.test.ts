// 验收测试：带沙箱起的 Claude，--settings 里多出来的 sandbox、env 两段，和章程多出来的那一段。只在内存里算，不起程序。
// 照单子「做什么」第 4 条逐项对（也是标准 6 的底子）。使用者的几份设置会跟这一份合起来，清单只会越合越长，所以要紧的都要明写「不许」。
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { COMMAND_SANDBOX_CHARTER, buildClaudeCommandSandboxSettings } from "./claude-command-sandbox.ts";
import { validateCharterText } from "./defaults.ts";

const CWD = "/workspace/repo-wt/review-7";
const GIT_COMMON_DIR = "/workspace/repo/.git";
const ROLE_DIR = "/tmp/orca-role.Ab12Cd34Ef";
const OUTPUT_DIR = "/tmp/orca-out.Ab12Cd34Ef";
const REMOTE_HOSTS = ["git.example.com", "mirror.example.org"];
const CREDENTIAL_FILES = ["/home/someone/.config/gh/hosts.yml", "/home/someone/.npmrc"];

const SettingsSchema = z.strictObject({
  sandbox: z.looseObject({
    network: z.looseObject({ allowedDomains: z.array(z.string()).optional(), deniedDomains: z.array(z.string()) }),
    filesystem: z.looseObject({ denyWrite: z.array(z.string()) }),
    credentials: z.looseObject({ files: z.array(z.strictObject({ path: z.string(), mode: z.string() })) }),
  }),
  env: z.record(z.string(), z.string()),
});

function buildInput(): unknown {
  return Object.freeze({
    cwd: CWD, gitCommonDir: GIT_COMMON_DIR, roleDirPath: ROLE_DIR, outputDirPath: OUTPUT_DIR,
    remoteHosts: Object.freeze([...REMOTE_HOSTS]), credentialFiles: Object.freeze([...CREDENTIAL_FILES]),
  });
}

function buildJson(): string {
  const build: unknown = buildClaudeCommandSandboxSettings;
  if (typeof build !== "function") throw new Error("没有导出 buildClaudeCommandSandboxSettings");
  return JSON.stringify(Reflect.apply(build, undefined, [buildInput()]));
}

const settings = (): z.infer<typeof SettingsSchema> => parseJson(buildJson(), SettingsSchema);

/** 按点号取一项：`network.strictAllowlist`。没写就是 undefined。 */
function settingAt(path: string): unknown {
  let node: unknown = settings().sandbox;
  for (const key of path.split(".")) {
    node = typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined;
  }
  return node;
}

/** 照 Claude Code 的说明判：不带通配只认这一个名字，`*.x` 只认子域名。 */
function isDenied(host: string): boolean {
  return settings().sandbox.network.deniedDomains.some((entry) =>
    entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry);
}

describe("「做什么」第 4 条：沙箱设置逐项", () => {
  it.each<[string, unknown, string]>([
    ["enabled", true, "沙箱没开"],
    ["failIfUnavailable", true, "沙箱起不来时命令照跑，不关在里面"],
    ["autoAllowBashIfSandboxed", false, "钩子停掉以后，进沙箱的照样自动放"],
    ["excludedCommands", ["orca *"], "少了交不出结论，多了就有别的命令跑到外面"],
    ["allowUnsandboxedCommands", true, "点了允许也出不来"],
    ["allowAppleEvents", false, "使用者开过，就能让外面的程序替它做事"],
    ["network.strictAllowlist", true, "没放行的地址会弹框"],
    ["network.allowLocalBinding", false, "使用者开过，本机端口全通，能指挥后台"],
    ["network.allowAllUnixSockets", false, "使用者开过，本机套接字全通"],
    ["filesystem.disabled", false, "使用者开过，写哪都行"],
    ["filesystem.allowWrite", [OUTPUT_DIR], "只许写产出目录"],
    ["credentials.preset", "standard", "使用者关过，默认藏的又读得到"],
  ])("%s 明写成 %j（不这么设：%s）", (path, expected, why) => {
    expect(settingAt(path), why).toEqual(expected);
  });

  it.each([
    ["工作目录", CWD],
    ["仓库公用的 .git", GIT_COMMON_DIR],
    ["角色目录", ROLE_DIR],
  ])("不许写的里有%s", (name, path) => {
    expect(settings().sandbox.filesystem.denyWrite, name).toContain(path);
  });

  it("产出目录不在不许写的里面，临时目录指的就是它，env 不带别的", () => {
    expect(settings().sandbox.filesystem.denyWrite.filter((path) => `${OUTPUT_DIR}/`.startsWith(`${path}/`))).toEqual([]);
    expect(settings().env).toEqual({ CLAUDE_CODE_TMPDIR: OUTPUT_DIR });
  });

  it.each([
    "github.com", "api.github.com", "ssh.github.com", "gist.github.com", "uploads.github.com", ...REMOTE_HOSTS,
  ])("%s 在不许连的里面", (host) => {
    expect(isDenied(host)).toBe(true);
  });

  it("一个地址也不放行，也不带会放宽沙箱的别的项", () => {
    expect(settings().sandbox.network.allowedDomains ?? []).toEqual([]);
    const loosening = [
      "filesystem.allowRead", "network.allowUnixSockets", "network.allowMachLookup",
      "network.httpProxyPort", "network.socksProxyPort", "enableWeakerNestedSandbox", "enableWeakerNetworkIsolation",
    ];
    expect(loosening.filter((path) => settingAt(path) !== undefined)).toEqual([]);
  });

  // 前十个是 Claude Code 说明里「默认藏的」那张表；逐条写进 files，使用者才压不过。后面是调用的人传进来的。
  it.each([
    "~/.ssh", "~/.aws", "~/.config/gcloud", "~/.azure", "~/.okta", "~/.vault-token",
    "~/.terraform.d/credentials.tfrc.json", "~/.terraformrc", "~/.gnupg", "~/.claude/.credentials.json",
    ...CREDENTIAL_FILES,
  ])("读不到 %s", (path) => {
    expect(settings().sandbox.credentials.files).toContainEqual({ path, mode: "deny" });
  });

  it("同样的入参，两次算出来逐字一样", () => {
    expect(buildJson()).toBe(buildJson());
  });
});

describe("「做什么」第 6 条：章程多的那一段", () => {
  const charter = (): string => z.string().parse(COMMAND_SANDBOX_CHARTER);

  it("是英文，过得了章程自己的检查", () => {
    expect(charter()).not.toMatch(/\p{Script=Han}/u);
    expect(validateCharterText("reviewer", charter())).toBeNull();
  });

  it.each([
    ["连 GitHub 的命令单独写一条", /\bgh\b|GitHub/u],
    ["后面最多接过滤", /pipe|filter/iu],
    ["沙箱里连不到本机后台", /localhost|\blocal\b|\borca\b/iu],
    ["临时目录用给它的那个", /TMPDIR/u],
    ["mktemp 要带模板", /mktemp[^\n]*X{3,}/u],
  ])("说到了：%s", (topic, pattern) => {
    expect(charter(), topic).toMatch(pattern);
  });
});
