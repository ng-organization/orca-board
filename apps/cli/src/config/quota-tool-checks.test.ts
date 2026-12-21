import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { resolveCliConfig, type ResolvedCliConfig } from "./config.ts";
import { buildQuotaToolDoctorChecks, runQuotaToolsSetupStep } from "./quota-tool-checks.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempFixture(): { readonly root: string; readonly fakeBin: string; readonly orcaHome: string; readonly configFile: string } {
  const root = mkdtempSync(join(tmpdir(), "orca-quota-checks-"));
  tempDirs.push(root);
  const fakeBin = join(root, "bin");
  const orcaHome = join(root, "orca-home");
  const configDir = join(orcaHome, "config");
  mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return { root, fakeBin, orcaHome, configFile: join(configDir, "config.toml") };
}

function createFakeExecutable(dir: string, name: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

async function loadFixtureConfig(fixture: ReturnType<typeof createTempFixture>): Promise<ResolvedCliConfig> {
  const res = await resolveCliConfig({
    env: { ORCA_HOME: fixture.orcaHome },
    homeDir: fixture.root,
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("expected config to resolve");
  return res.config;
}

describe("resolveCliConfig quotaTools and localQuotaCommands", () => {
  it("merges [quota_tools] overrides with defaults and extracts local [providers.*].quota_command only from local config", async () => {
    const fixture = createTempFixture();
    writeFileSync(
      fixture.configFile,
      [
        "[quota_tools.claude_code]",
        'install_command = "pkg install demo-quota"',
        "[providers.claude_code]",
        'quota_command = ["/custom/demo-bin", "--json"]',
        "[providers.codex]",
        "quota_command = []",
      ].join("\n"),
      "utf8",
    );
    const config = await loadFixtureConfig(fixture);
    expect(config.quotaTools.claude_code).toMatchObject({
      install_command: "pkg install demo-quota",
    });
    expect(config.quotaTools.claude_code?.tool_name).toBeDefined();
    expect(config.localQuotaCommands).toEqual({
      claude_code: ["/custom/demo-bin", "--json"],
    });
  });
});

describe("runQuotaToolsSetupStep", () => {
  it("warns honestly when patchConfigTomlPaths skips writing because [providers] is an inline table", async () => {
    const fixture = createTempFixture();
    createFakeExecutable(fixture.fakeBin, "demo-probe");
    writeFileSync(
      fixture.configFile,
      [
        "providers = { agy = {} }",
        "[quota_tools.claude_code]",
        'tool_name = "demo-tool"',
        'query_command = ["demo-probe", "list", "--json"]',
        'install_command = "pkg install demo-tool"',
      ].join("\n"),
      "utf8",
    );
    const config = await loadFixtureConfig(fixture);
    const checks = runQuotaToolsSetupStep({
      config,
      env: { PATH: fixture.fakeBin },
      translator: createI18nCliTranslator("en"),
    });
    const claude = checks.find((item) => item.id === "quota_tool_claude_code");
    expect(claude).toBeDefined();
    expect(claude?.status).toBe("warn");
    expect(claude?.data).toMatchObject({ provider: "claude_code", state: "write_skipped", toolName: "demo-tool" });
    expect(claude?.summary).toContain("could not write");
    expect(claude?.hint).toContain("[providers.claude_code]");
  });

  it("writes detected agy tool and preserves existing claude_code config", async () => {
    const fixture = createTempFixture();
    const agyBin = createFakeExecutable(fixture.fakeBin, "demo-agy-cli");
    writeFileSync(
      fixture.configFile,
      [
        "[providers.claude_code]",
        'quota_command = ["/keep/me", "--json"]',
        "[quota_tools.agy]",
        'tool_name = "demo-agy"',
        'query_command = ["demo-agy-cli", "list", "--json"]',
      ].join("\n"),
      "utf8",
    );
    const config = await loadFixtureConfig(fixture);
    const checks = runQuotaToolsSetupStep({
      config,
      env: { PATH: fixture.fakeBin },
      translator: createI18nCliTranslator("zh-CN"),
    });
    expect(checks.find((c) => c.id === "quota_tool_claude_code")?.data).toMatchObject({ state: "preserved" });
    expect(checks.find((c) => c.id === "quota_tool_agy")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "quota_tool_agy")?.data).toMatchObject({ state: "configured" });
    const written = readFileSync(fixture.configFile, "utf8");
    expect(written).toContain(`quota_command = ["${agyBin}", "list", "--json"]`);
    expect(written).toContain('quota_command = ["/keep/me", "--json"]');
  });
});

describe("buildQuotaToolDoctorChecks", () => {
  it("reports pass when configured executable exists and warn with/without install command when missing", async () => {
    const fixture = createTempFixture();
    const existingBin = createFakeExecutable(fixture.fakeBin, "demo-ok");
    writeFileSync(
      fixture.configFile,
      [
        "[quota_tools.claude_code]",
        'tool_name = "demo-tool"',
        'install_command = "pkg install demo-tool"',
        "[providers.claude_code]",
        'quota_command = ["/missing/path/demo-tool", "list"]',
        "[providers.agy]",
        `quota_command = ["${existingBin}", "list"]`,
        "[providers.codex]",
        'quota_command = ["missing-bare-bin", "list"]',
      ].join("\n"),
      "utf8",
    );
    const config = await loadFixtureConfig(fixture);
    const checks = buildQuotaToolDoctorChecks({
      config,
      env: { PATH: fixture.fakeBin },
      translator: createI18nCliTranslator("en"),
    });
    const claude = checks.find((c) => c.id === "quota_tool_claude_code");
    const agy = checks.find((c) => c.id === "quota_tool_agy");
    const codex = checks.find((c) => c.id === "quota_tool_codex");
    expect(claude?.status).toBe("warn");
    expect(claude?.summary).toContain("demo-tool");
    expect(claude?.summary).toContain("pkg install demo-tool");
    expect(agy?.status).toBe("pass");
    expect(codex?.status).toBe("warn");
    expect(codex?.data).toMatchObject({ state: "configured_missing_bin" });
  });

  it("warns to run orca setup when a tool is found on PATH but unconfigured, without writing config.toml", async () => {
    const fixture = createTempFixture();
    createFakeExecutable(fixture.fakeBin, "cswap");
    const config = await loadFixtureConfig(fixture);
    const checks = buildQuotaToolDoctorChecks({
      config,
      env: { PATH: fixture.fakeBin },
      translator: createI18nCliTranslator("zh-CN"),
    });
    const claude = checks.find((c) => c.id === "quota_tool_claude_code");
    expect(claude?.status).toBe("warn");
    expect(claude?.summary).toContain("orca setup");
    expect(claude?.data).toMatchObject({ state: "detected_unconfigured" });
    expect(existsSync(fixture.configFile)).toBe(false);
  });
});
