// 派活前核对目标设备的防泄露三项：git / gh 替身在不在、对不对，gitleaks 版本，私人词配置读不读得到。
import { describe, expect, it } from "vitest";
import {
  DIGEST, EXPECTED, FakeDeviceClient, GH_SHIM, GIT_SHIM, MANIFEST, PRIVATE_WORDS, RELEASES, TARGET,
  device, digestLine, failedChecks, ghLauncher, gitLauncher, preflight, refusalText, type DevicePatch,
} from "./work-group-device-check-test-fixture.ts";
import { checkTargetDevicePreflight } from "./work-group-device-check.ts";

interface Break { readonly name: string; readonly patch: DevicePatch; readonly hint?: RegExp }

describe("git / gh 替身", () => {
  const BREAKS: readonly Break[] = [
    { name: "PATH 里的 git 是原生程序（替身装了但没排在前面）", patch: { path: { git: "/usr/bin/git" } } },
    { name: "PATH 里的 gh 是原生程序", patch: { path: { gh: "/usr/bin/gh" } } },
    { name: "PATH 里找不到 git", patch: { path: { git: null } } },
    { name: "gh 启动脚本的摘要不是 64 位十六进制", patch: { files: { [GH_SHIM]: ghLauncher({ digestLine: digestLine("not-a-digest") }) } } },
    { name: "git 启动脚本的摘要跟主控机的不一样", patch: { files: { [GIT_SHIM]: gitLauncher({ digestLine: digestLine("0ff1".repeat(16)) }) } } },
    { name: "gh 启动脚本没有摘要那一行", patch: { files: { [GH_SHIM]: ghLauncher({ digestLine: null }) } } },
    { name: "快照清单不存在", patch: { files: { [MANIFEST]: null } } },
    { name: "快照清单读不了", patch: { files: { [MANIFEST]: { data: JSON.stringify({ version: EXPECTED.shimVersion }), readable: false } } } },
    { name: "快照清单的版本跟主控机的不一样", patch: { files: { [MANIFEST]: { data: JSON.stringify({ version: "0000000-deadbeef", sourceCommit: "0000000" }) } } }, hint: /0000000-deadbeef/u },
    { name: "快照清单不是合法 JSON", patch: { files: { [MANIFEST]: { data: "{ version: broken" } } } },
    {
      name: "gh 指到另一个快照目录，那里的版本不对", hint: /gh shim's manifest\.json version mismatch.*got unreadable version \(version_mismatch\)/u,
      patch: { files: { [GH_SHIM]: ghLauncher({ release: "other-version" }), [`${RELEASES}/other-version/manifest.json`]: { data: JSON.stringify({ version: "wrong-version" }) } } },
    },
  ];
  it.each(BREAKS)("$name：拒派并提示重装替身", async ({ patch, hint }) => {
    const { result } = await preflight(device(patch));
    expect(failedChecks(result)).toEqual(["leak_guard_shims"]);
    expect(result.ok).toBe(false);
    expect(refusalText(result)).toMatch(/install-shims/u);
    expect(refusalText(result)).toMatch(hint ?? /\S/u);
  });

  it("摘要只差大小写算一样", async () => {
    const { result } = await preflight(device({ files: { [GIT_SHIM]: gitLauncher({ digestLine: digestLine(DIGEST.toUpperCase()) }) } }));
    expect(result.ok, refusalText(result)).toBe(true);
  });

  it("主控机自己的摘要就不对时，不拿它去比，替身和私人词都算没过", async () => {
    const client = new FakeDeviceClient({ [TARGET]: device() });
    const result = await checkTargetDevicePreflight({ client, expected: { ...EXPECTED, shimDigest: "not-hex" } }, { machine: TARGET });
    expect(result.ok).toBe(false);
    expect(failedChecks(result)).toEqual(["leak_guard_shims", "private_words"]);
    expect(client.calls.filter((call) => call.argv[0] === "which")).toEqual([]);
  });
});

describe("gitleaks 版本要跟钉定的完全一样", () => {
  it.each(["8.30.1\n", "v8.30.1\n"])("%j 放行", async (gitleaks) => {
    const { result } = await preflight(device({ gitleaks }));
    expect(result.ok, refusalText(result)).toBe(true);
  });

  it.each(["8.30.0\n", "v8.31.1\n", "9.30.1\n", "8.30.10\n", "8.3.1\n", null])("%j 拒派", async (gitleaks) => {
    const { result } = await preflight(device({ gitleaks }));
    expect(failedChecks(result)).toEqual(["gitleaks"]);
    expect(result.ok).toBe(false);
  });

  it("替身里没写 gitleaks 在哪，就查 PATH 里的那个", async () => {
    const { result, client } = await preflight(device({ files: { [GIT_SHIM]: gitLauncher({ gitleaksBin: null }), [GH_SHIM]: ghLauncher({ gitleaksBin: null }) } }));
    expect(result.ok, refusalText(result)).toBe(true);
    expect(client.calls.map((call) => call.argv.join(" ")).filter((command) => command.includes("gitleaks version"))).toEqual(["gitleaks version"]);
  });
});

describe("私人词配置", () => {
  const OTHER_WORDS = "/home/dev/.config/orca-board/gitleaks-private-gh.toml";
  const BREAKS: readonly Break[] = [
    { name: "不存在", patch: { files: { [PRIVATE_WORDS]: null } } },
    { name: "存在但读不了", patch: { files: { [PRIVATE_WORDS]: { data: "[[rules]]\n", readable: false } } } },
    { name: "git 和 gh 各用一份、其中一份读不到", patch: { files: { [GH_SHIM]: ghLauncher({ privateWords: OTHER_WORDS }) } }, hint: /named by the gh shim is missing or unreadable: exit code 1/u },
  ];
  it.each(BREAKS)("$name：拒派", async ({ patch, hint }) => {
    const { result } = await preflight(device(patch));
    expect(failedChecks(result)).toEqual(["private_words"]);
    expect(result.ok).toBe(false);
    expect(refusalText(result)).toMatch(hint ?? /\S/u);
  });
});
