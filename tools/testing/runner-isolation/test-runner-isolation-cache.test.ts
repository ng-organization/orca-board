import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pinTestRunnerCaches } from "./test-runner-isolation-cache.ts";

function expectedPlatformPnpmHome(homeDir: string): string {
  if (process.platform === "darwin") {
    return join(homeDir, "Library", "pnpm");
  }
  if (process.platform === "win32") {
    return join(homeDir, "AppData", "Local", "pnpm");
  }
  return join(homeDir, ".local", "share", "pnpm");
}

describe("pinTestRunnerCaches pnpm store path resolution", () => {
  it("preserves a preset absolute PNPM_HOME and pins pnpm_config_store_dir to join(PNPM_HOME, 'store')", () => {
    const customPnpmHome = resolve("/runner/setup-pnpm/node_modules/.bin");
    const fakeHome = resolve("/home/runner");

    const envFromEffectiveHome: Record<string, string | undefined> = {
      HOME: fakeHome,
      PNPM_HOME: customPnpmHome,
    };
    pinTestRunnerCaches(envFromEffectiveHome, { useSystemHome: false });
    expect(envFromEffectiveHome["PNPM_HOME"]).toBe(customPnpmHome);
    expect(envFromEffectiveHome["pnpm_config_store_dir"]).toBe(
      join(customPnpmHome, "store"),
    );

    const envFromSystemHome: Record<string, string | undefined> = {
      HOME: fakeHome,
      PNPM_HOME: customPnpmHome,
    };
    pinTestRunnerCaches(envFromSystemHome, { useSystemHome: true });
    expect(envFromSystemHome["PNPM_HOME"]).toBe(customPnpmHome);
    expect(envFromSystemHome["pnpm_config_store_dir"]).toBe(
      join(customPnpmHome, "store"),
    );
  });

  it("does not overwrite pnpm_config_store_dir when already preset", () => {
    const customPnpmHome = resolve("/runner/setup-pnpm/node_modules/.bin");
    const presetStoreDir = resolve("/custom/pnpm-store");
    const env: Record<string, string | undefined> = {
      HOME: resolve("/home/runner"),
      PNPM_HOME: customPnpmHome,
      pnpm_config_store_dir: presetStoreDir,
    };

    pinTestRunnerCaches(env, { useSystemHome: false });

    expect(env["PNPM_HOME"]).toBe(customPnpmHome);
    expect(env["pnpm_config_store_dir"]).toBe(presetStoreDir);
  });

  it("derives both default PNPM_HOME and join(PNPM_HOME, 'store') when PNPM_HOME is unset", () => {
    const fakeHome = resolve("/home/runner");
    const expectedPnpmHome = expectedPlatformPnpmHome(fakeHome);
    const env: Record<string, string | undefined> = {
      HOME: fakeHome,
    };

    pinTestRunnerCaches(env, { useSystemHome: false });

    expect(env["PNPM_HOME"]).toBe(expectedPnpmHome);
    expect(env["pnpm_config_store_dir"]).toBe(join(expectedPnpmHome, "store"));
  });

  it("falls back to the default home-based store path when PNPM_HOME is not an absolute path", () => {
    const fakeHome = resolve("/home/runner");
    const expectedDefaultHome = expectedPlatformPnpmHome(fakeHome);
    const env: Record<string, string | undefined> = {
      HOME: fakeHome,
      PNPM_HOME: "relative/pnpm-home",
    };

    pinTestRunnerCaches(env, { useSystemHome: false });

    expect(env["PNPM_HOME"]).toBe("relative/pnpm-home");
    expect(env["pnpm_config_store_dir"]).toBe(
      join(expectedDefaultHome, "store"),
    );
  });
});
