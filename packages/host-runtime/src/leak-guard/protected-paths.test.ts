import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveInstallPaths, resolveRuntimePaths } from "../paths/data-locations.ts";
import {
  collectProtectedLeakGuardPaths,
  isManagedOrcaLauncherFile,
  purgeNonProtectedDataHoldingLock,
  removeTreePreservingProtectedPaths,
} from "./protected-paths.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("protected-paths leak-guard & symlinked configDir safety", () => {

  it("preserves symlinked configDir and private guard files during purge while removing config.toml", () => {
    const root = mkdtempSync(join(tmpdir(), "orca-prot-sym-"));
    tempRoots.push(root);
    const homeDir = join(root, "home");
    const dotfilesConfig = join(root, "dotfiles", "orca-board-config");
    mkdirSync(join(homeDir, ".config"), { recursive: true });
    mkdirSync(dotfilesConfig, { recursive: true });

    const privateToml = join(dotfilesConfig, "gitleaks-private.toml");
    const ownerExclude = join(dotfilesConfig, "owner-quote-exclude.txt");
    const configToml = join(dotfilesConfig, "config.toml");
    const extraNote = join(dotfilesConfig, "temp-local.toml");
    writeFileSync(privateToml, "title = 'private'\n", "utf8");
    writeFileSync(ownerExclude, "secret-phrase\n", "utf8");
    writeFileSync(configToml, "[server]\nport = 19991\n", "utf8");
    writeFileSync(extraNote, "temp = true\n", "utf8");

    const symlinkConfigDir = join(homeDir, ".config", "orca-board");
    symlinkSync(dotfilesConfig, symlinkConfigDir, "dir");

    const env = { HOME: homeDir };
    const installPaths = resolveInstallPaths({ env, homeDir });
    const rt = resolveRuntimePaths({ env, homeDir });
    mkdirSync(rt.dataDir, { recursive: true });
    writeFileSync(rt.dbFile, "sqlite-bytes", "utf8");

    const guarded = collectProtectedLeakGuardPaths(installPaths, rt, env, homeDir);
    purgeNonProtectedDataHoldingLock(rt, guarded.protectedSet, new Set(["upgrade.lock"]));

    expect(lstatSync(symlinkConfigDir).isSymbolicLink()).toBe(true);
    expect(existsSync(privateToml)).toBe(true);
    expect(existsSync(ownerExclude)).toBe(true);
    expect(existsSync(configToml)).toBe(false);
    expect(existsSync(extraNote)).toBe(false);
    expect(existsSync(rt.dbFile)).toBe(false);
  });

  it("refuses to unlink a symlink pointing directly to a protected directory", () => {
    const root = mkdtempSync(join(tmpdir(), "orca-prot-link-"));
    tempRoots.push(root);
    const shimsReal = join(root, "real-shims");
    mkdirSync(shimsReal, { recursive: true });
    const binFile = join(shimsReal, "gitleaks");
    writeFileSync(binFile, "binary", "utf8");
    const linkToShims = join(root, "alias-shims");
    symlinkSync(shimsReal, linkToShims, "dir");

    removeTreePreservingProtectedPaths(linkToShims, new Set([shimsReal]));
    expect(lstatSync(linkToShims).isSymbolicLink()).toBe(true);
    expect(existsSync(binFile)).toBe(true);
  });
});

describe("protected-paths launcher identification", () => {
  it("identifies managed orca launcher wrappers and skips foreign binaries", () => {
    const root = mkdtempSync(join(tmpdir(), "orca-launcher-chk-"));
    tempRoots.push(root);
    const installRoot = join(root, "install");
    const managedLauncher = join(root, "orca-managed");
    const foreignLauncher = join(root, "orca-foreign");
    writeFileSync(
      managedLauncher,
      `#!/bin/sh\nexec '${join(installRoot, "current", "bin", "orca")}' "$@"\n`,
      "utf8",
    );
    writeFileSync(foreignLauncher, "#!/bin/sh\nexec '/opt/other-orca/bin/orca' \"$@\"\n", "utf8");

    expect(isManagedOrcaLauncherFile(managedLauncher, installRoot)).toBe(true);
    expect(isManagedOrcaLauncherFile(foreignLauncher, installRoot)).toBe(false);
  });
});
