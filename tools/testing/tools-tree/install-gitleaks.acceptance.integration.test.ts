import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createInstallerSandbox,
  describeRun,
  type HashTool,
  type InstallerSandbox,
  type Platform,
} from "./install-gitleaks.acceptance.integration-helper.ts";

const VERSION = "8.30.1";
const RELEASE_BASE = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}`;
const VERSION_LINE = /^v?8\.30\.1$/u;

interface SupportedPlatform extends Platform {
  readonly asset: string;
  readonly officialSha256: string;
}

const DARWIN_ARM64: SupportedPlatform = {
  label: "Darwin-arm64",
  kernel: "Darwin",
  machine: "arm64",
  asset: `gitleaks_${VERSION}_darwin_arm64.tar.gz`,
  officialSha256: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
};
const LINUX_X86_64: SupportedPlatform = {
  label: "Linux-x86_64",
  kernel: "Linux",
  machine: "x86_64",
  asset: `gitleaks_${VERSION}_linux_x64.tar.gz`,
  officialSha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
};
const LINUX_AARCH64: SupportedPlatform = {
  label: "Linux-aarch64",
  kernel: "Linux",
  machine: "aarch64",
  asset: `gitleaks_${VERSION}_linux_arm64.tar.gz`,
  officialSha256: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
};

const UNKNOWN_PLATFORMS: readonly Platform[] = [
  { label: "FreeBSD-amd64", kernel: "FreeBSD", machine: "amd64" },
  { label: "Linux-armv7l", kernel: "Linux", machine: "armv7l" },
  { label: "Linux-i686", kernel: "Linux", machine: "i686" },
  { label: "MINGW64_NT-10.0-x86_64", kernel: "MINGW64_NT-10.0", machine: "x86_64" },
];

let sandbox: InstallerSandbox | null = null;

function useSandbox(): InstallerSandbox {
  if (sandbox === null) throw new Error("沙箱还没建好");
  return sandbox;
}

beforeAll(async () => {
  sandbox = await createInstallerSandbox(VERSION);
});

afterAll(() => {
  sandbox?.dispose();
});

describe("第 5 条（按平台选校验工具）：校验通过时装上 8.30.1", () => {
  const cases: readonly { readonly platform: SupportedPlatform; readonly hashTools: readonly HashTool[]; readonly note: string }[] = [
    { platform: DARWIN_ARM64, hashTools: ["shasum"], note: "只有 shasum、没有 sha256sum，像较早的 macOS" },
    { platform: DARWIN_ARM64, hashTools: ["sha256sum", "shasum"], note: "sha256sum 和 shasum 都有，像较新的 macOS" },
    { platform: LINUX_X86_64, hashTools: ["sha256sum"], note: "只有 sha256sum；第 4 条 Linux 行为和校验和不变" },
    { platform: LINUX_X86_64, hashTools: ["sha256sum", "shasum"], note: "两个都有；第 4 条 CI 的 Linux 机器" },
    { platform: LINUX_AARCH64, hashTools: ["sha256sum"], note: "只有 sha256sum；第 4 条 Linux 行为和校验和不变" },
  ];

  it.each(cases)("第 5 条：$platform.label 上（$note），下载该平台官方包、校验通过、装上 8.30.1", async ({ platform, hashTools }) => {
    const box = useSandbox();
    const run = await box.run({ platform, hashTools, payload: "official-stand-in", officialSha256: platform.officialSha256 });
    expect(run.stderr, describeRun(run)).not.toContain("不支持的平台");
    expect(run.downloads, describeRun(run)).toContain(`${RELEASE_BASE}/${platform.asset}`);
    expect(run.code, describeRun(run)).toBe(0);
    expect(existsSync(join(run.dest, "gitleaks")), describeRun(run)).toBe(true);
    expect(await box.installedVersion(run.dest)).toMatch(VERSION_LINE);
  });
});

describe("第 2 条：下载到的包和官方校验和对不上时不装", () => {
  const cases: readonly { readonly platform: SupportedPlatform; readonly hashTools: readonly HashTool[] }[] = [
    { platform: DARWIN_ARM64, hashTools: ["shasum"] },
    { platform: DARWIN_ARM64, hashTools: ["sha256sum", "shasum"] },
    { platform: LINUX_X86_64, hashTools: ["sha256sum"] },
    { platform: LINUX_AARCH64, hashTools: ["sha256sum"] },
  ];

  it.each(cases)("第 2 条：$platform.label（校验工具 $hashTools）下到被改过的包：退出码非 0，目录里没有 gitleaks", async ({ platform, hashTools }) => {
    const run = await useSandbox().run({ platform, hashTools, payload: "tampered", officialSha256: platform.officialSha256 });
    expect(run.stderr, describeRun(run)).not.toContain("不支持的平台");
    expect(run.downloads, describeRun(run)).toContain(`${RELEASE_BASE}/${platform.asset}`);
    expect(run.code, describeRun(run)).not.toBe(0);
    expect(existsSync(join(run.dest, "gitleaks")), describeRun(run)).toBe(false);
  });
});

describe("第 5 条（按平台选校验工具）：找不到能用的校验工具时不装", () => {
  it.each([DARWIN_ARM64, LINUX_X86_64, LINUX_AARCH64])(
    "第 5 条：$label 上 sha256sum、shasum 都没有：退出码非 0，目录里没有 gitleaks",
    async (platform) => {
      const run = await useSandbox().run({ platform, hashTools: [], payload: "official-stand-in", officialSha256: platform.officialSha256 });
      expect(run.stderr, describeRun(run)).not.toContain("不支持的平台");
      expect(run.code, describeRun(run)).not.toBe(0);
      expect(existsSync(join(run.dest, "gitleaks")), describeRun(run)).toBe(false);
    },
  );
});

describe("第 3 条：不认识的平台照旧报「不支持的平台」", () => {
  it.each(UNKNOWN_PLATFORMS)("第 3 条：$label 报「不支持的平台」，退出码非 0，不下载、不装", async (platform) => {
    const run = await useSandbox().run({
      platform,
      hashTools: ["sha256sum", "shasum"],
      payload: "official-stand-in",
      officialSha256: LINUX_X86_64.officialSha256,
    });
    expect(run.code, describeRun(run)).not.toBe(0);
    expect(run.stderr, describeRun(run)).toContain("不支持的平台");
    expect(run.downloads, describeRun(run)).toEqual([]);
    expect(existsSync(join(run.dest, "gitleaks")), describeRun(run)).toBe(false);
  });
});
