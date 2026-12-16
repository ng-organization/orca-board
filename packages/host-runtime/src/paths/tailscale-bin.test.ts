import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  DEFAULT_TAILSCALE_BIN,
  MACOS_TAILSCALE_APP_BIN,
  ORCA_TAILSCALE_APP_BIN_ENV,
  TAILSCALE_BE_CLI_ENV,
  resolveTailscaleCommand,
  type ResolveTailscaleCommandOptions,
  type ResolvedTailscaleCommand,
  type TailscaleCommandSource,
} from "../index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-ts-bin-unit-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeFile(filePath: string, mode: number): void {
  writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode });
  chmodSync(filePath, mode);
}

function resolveWith(options: ResolveTailscaleCommandOptions): ResolvedTailscaleCommand {
  return resolveTailscaleCommand(options);
}

it("exports stable constants and prefers executable regular files in PATH while skipping directories and non-executables", () => {
  expect(DEFAULT_TAILSCALE_BIN).toBe("tailscale");
  expect(MACOS_TAILSCALE_APP_BIN).toBe("/Applications/Tailscale.app/Contents/MacOS/tailscale");
  expect(ORCA_TAILSCALE_APP_BIN_ENV).toBe("ORCA_TAILSCALE_APP_BIN");
  expect(TAILSCALE_BE_CLI_ENV).toBe("TAILSCALE_BE_CLI");

  const root = createTempDir();
  const dirCollision = join(root, "dir-entry");
  const nonExecDir = join(root, "non-exec");
  const validPathDir = join(root, "valid-bin");
  const appDir = join(root, "fake-app");
  for (const d of [join(dirCollision, "tailscale"), nonExecDir, validPathDir, appDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFakeFile(join(nonExecDir, "tailscale"), 0o644);
  const pathExecutable = join(validPathDir, "tailscale");
  writeFakeFile(pathExecutable, 0o755);
  const appExecutable = join(appDir, "tailscale");
  writeFakeFile(appExecutable, 0o755);

  const inputEnv: Readonly<Record<string, string | undefined>> = {
    PATH: [dirCollision, nonExecDir, validPathDir].join(":"),
    [ORCA_TAILSCALE_APP_BIN_ENV]: appExecutable,
    TAILSCALE_BE_CLI: "0",
  };
  const resolved = resolveWith({
    env: inputEnv,
    platform: "darwin",
    pathDelimiter: ":",
  });
  const expectedSource: TailscaleCommandSource = "path";
  expect(resolved.source).toBe(expectedSource);
  expect(resolved.bin).toBe(pathExecutable);
  expect(resolved.env[TAILSCALE_BE_CLI_ENV]).toBe("1");
  expect(inputEnv[TAILSCALE_BE_CLI_ENV]).toBe("0");
});

it("falls back to ORCA_TAILSCALE_APP_BIN or macosAppBin when PATH lacks tailscale and isolates missing override from host App bundle", () => {
  const root = createTempDir();
  const emptyPath = join(root, "empty");
  const appDir = join(root, "app");
  mkdirSync(emptyPath, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  const appBin = join(appDir, "tailscale");
  writeFakeFile(appBin, 0o755);

  const fromEnv = resolveWith({
    bin: "tailscale",
    env: { PATH: emptyPath, [ORCA_TAILSCALE_APP_BIN_ENV]: appBin },
    platform: "linux",
  });
  expect(fromEnv.source).toBe("macos_app");
  expect(fromEnv.bin).toBe(appBin);
  expect(fromEnv.env[TAILSCALE_BE_CLI_ENV]).toBe("1");

  const fromOption = resolveWith({
    env: { PATH: emptyPath },
    macosAppBin: appBin,
    platform: "linux",
  });
  expect(fromOption.source).toBe("macos_app");
  expect(fromOption.bin).toBe(appBin);

  const missingAppOverride = resolveWith({
    env: {
      PATH: emptyPath,
      [ORCA_TAILSCALE_APP_BIN_ENV]: join(root, "missing-app-tailscale"),
    },
    platform: "darwin",
  });
  expect(missingAppOverride.source).toBe("fallback");
  expect(missingAppOverride.bin).toBe(DEFAULT_TAILSCALE_BIN);
  expect(missingAppOverride.env[TAILSCALE_BE_CLI_ENV]).toBe("1");
});

it("never checks macOS App bundle on non-darwin without override and never falls back when an explicit custom bin is configured", () => {
  const root = createTempDir();
  const pathDir = join(root, "path-bin");
  const appDir = join(root, "app-bin");
  mkdirSync(pathDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  writeFakeFile(join(pathDir, "tailscale"), 0o755);
  const appBin = join(appDir, "tailscale");
  writeFakeFile(appBin, 0o755);

  const linuxNoOverride = resolveWith({
    env: { PATH: join(root, "empty-path") },
    platform: "linux",
  });
  expect(linuxNoOverride.source).toBe("fallback");
  expect(linuxNoOverride.bin).toBe(DEFAULT_TAILSCALE_BIN);
  expect(linuxNoOverride.env[TAILSCALE_BE_CLI_ENV]).toBe("1");

  const missingCustom = join(root, "custom-nonexistent-tailscale");
  const explicitMissing = resolveWith({
    bin: missingCustom,
    env: { PATH: pathDir, [ORCA_TAILSCALE_APP_BIN_ENV]: appBin },
    platform: "darwin",
    pathDelimiter: ":",
  });
  expect(explicitMissing.source).toBe("explicit");
  expect(explicitMissing.bin).toBe(missingCustom);
  expect(explicitMissing.env[TAILSCALE_BE_CLI_ENV]).toBe("1");

  const explicitNul = resolveWith({
    bin: "tailscale\0invalid",
    env: { PATH: pathDir, [ORCA_TAILSCALE_APP_BIN_ENV]: appBin },
    platform: "darwin",
    pathDelimiter: ":",
  });
  expect(explicitNul.source).toBe("explicit");
  expect(explicitNul.bin).toBe("tailscale\0invalid");
  expect(explicitNul.env[TAILSCALE_BE_CLI_ENV]).toBe("1");
});
