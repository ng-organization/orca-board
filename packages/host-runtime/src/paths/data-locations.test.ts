import { userInfo } from "node:os";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  DEFAULT_SERVER_PORT,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  deriveIsolatedPort,
  formatRemoteDefaultPath,
  getDefaultAppDirSegments,
  normalizeOrcaHome,
  resolveAccountConfigDir,
  resolveDefaultAppDirs,
  resolveEffectiveHomeDir,
  resolveLegacyShimsInstallDir,
  resolvePrivateGitleaksConfigFile,
  resolveRuntimePaths,
  resolveShimsInstallDir,
  resolveXdgCacheHome,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  resolveXdgStateHome,
} from "./data-locations.ts";

it("ignores relative XDG variables and uses absolute XDG variables", () => {
  const rel = resolveRuntimePaths({
    env: {
      HOME: "/virtual/home",
      XDG_CONFIG_HOME: "cfg",
      XDG_DATA_HOME: "data",
      XDG_STATE_HOME: "state",
    },
  });
  expect(rel.configDir).toBe("/virtual/home/.config/orca-board");
  expect(rel.dataDir).toBe("/virtual/home/.local/share/orca-board");
  expect(rel.stateDir).toBe("/virtual/home/.local/state/orca-board");
  expect(rel.logDir).toBe("/virtual/home/.local/state/orca-board/logs");

  const abs = resolveRuntimePaths({
    env: {
      HOME: "/virtual/home",
      XDG_CONFIG_HOME: "/virtual/xc",
      XDG_DATA_HOME: "/virtual/xd",
      XDG_STATE_HOME: "/virtual/xs",
    },
  });
  expect(abs.configDir).toBe("/virtual/xc/orca-board");
  expect(abs.dataDir).toBe("/virtual/xd/orca-board");
  expect(abs.stateDir).toBe("/virtual/xs/orca-board");
  expect(abs.logDir).toBe("/virtual/xs/orca-board/logs");
  expect(abs.claudeStatuslineStateFile).toBe(
    "/virtual/xs/orca-board/claude-statusline-state.json",
  );
  expect(abs.claudeSessionQuotaDir).toBe(
    "/virtual/xs/orca-board/claude-session-quota",
  );
});

it("falls back to system account home when HOME is empty, blank, relative, or unset", () => {
  const sysHome = userInfo().homedir;
  expect(resolveEffectiveHomeDir({ HOME: "" })).toBe(sysHome);
  expect(resolveEffectiveHomeDir({ HOME: "   " })).toBe(sysHome);
  expect(resolveEffectiveHomeDir({ HOME: "rel" })).toBe(sysHome);
  expect(resolveEffectiveHomeDir({})).toBe(sysHome);
  expect(resolveEffectiveHomeDir({ HOME: "/virtual/home" }, "/fallback")).toBe("/virtual/home");
  expect(resolveEffectiveHomeDir({ HOME: "" }, "/fallback")).toBe("/fallback");
});

it("separates accountConfigDir from ORCA_HOME-isolated configDir", () => {
  const paths = resolveRuntimePaths({
    env: {
      HOME: "/virtual/home",
      XDG_CONFIG_HOME: "/virtual/xc",
      ORCA_HOME: "/iso/a",
    },
  });
  expect(paths.isolated).toBe(true);
  expect(paths.orcaHomeRoot).toBe("/iso/a");
  expect(paths.configDir).toBe("/iso/a/config");
  expect(paths.accountConfigDir).toBe("/virtual/xc/orca-board");
  expect(resolveAccountConfigDir({ env: { HOME: "/virtual/home", ORCA_HOME: "/iso/a" } })).toBe(
    "/virtual/home/.config/orca-board",
  );
  expect(
    resolveAccountConfigDir({ env: { HOME: "/virtual/home", XDG_CONFIG_HOME: "rel-cfg" } }),
  ).toBe("/virtual/home/.config/orca-board");
});

it("handles blank --orca-home override, trims spaces, and resolves relative paths", () => {
  expect(normalizeOrcaHome("   ", { ORCA_HOME: "/iso/a" })).toBe("/iso/a");
  expect(normalizeOrcaHome(" /iso/b ", {})).toBe("/iso/b");
  expect(normalizeOrcaHome(" rel-iso ", {})).toBe(resolve("rel-iso"));
  expect(deriveIsolatedPort("/iso/b")).toBe(25743);
  expect(deriveIsolatedPort(" /iso/b ")).toBe(deriveIsolatedPort("/iso/b"));

  const relDirs = resolveRuntimePaths({
    env: {
      HOME: "/virtual/home",
      ORCA_DATA_DIR: "rel-data",
      ORCA_STATE_DIR: "rel-state",
      ORCA_LOG_DIR: " rel-log ",
    },
  });
  expect(relDirs.dataDir).toBe(resolve("rel-data"));
  expect(relDirs.stateDir).toBe(resolve("rel-state"));
  expect(relDirs.logDir).toBe(resolve("rel-log"));
  expect(relDirs.defaultPort).toBe(DEFAULT_SERVER_PORT);
});

it("resolves XDG base dirs, private gitleaks config path, and remote default paths", () => {
  expect(resolveXdgConfigHome({ env: { HOME: "/v/h" } })).toBe("/v/h/.config");
  expect(resolveXdgConfigHome({ env: { HOME: "/v/h", XDG_CONFIG_HOME: "/v/xc" } })).toBe("/v/xc");
  expect(resolveXdgConfigHome({ env: { HOME: "/v/h", XDG_CONFIG_HOME: "rel" } })).toBe("/v/h/.config");
  expect(resolveXdgDataHome({ env: { HOME: "/v/h" } })).toBe("/v/h/.local/share");
  expect(resolveXdgDataHome({ env: { HOME: "/v/h", XDG_DATA_HOME: "/v/xd" } })).toBe("/v/xd");
  expect(resolveXdgDataHome({ env: { HOME: "/v/h", XDG_DATA_HOME: "rel" } })).toBe("/v/h/.local/share");
  expect(resolveXdgStateHome({ env: { HOME: "/v/h" } })).toBe("/v/h/.local/state");
  expect(resolveXdgStateHome({ env: { HOME: "/v/h", XDG_STATE_HOME: "/v/xs" } })).toBe("/v/xs");
  expect(resolveXdgStateHome({ env: { HOME: "/v/h", XDG_STATE_HOME: "rel" } })).toBe("/v/h/.local/state");
  expect(resolveXdgCacheHome({ env: { HOME: "/v/h" } })).toBe("/v/h/.cache");
  expect(resolveXdgCacheHome({ env: { HOME: "/v/h", XDG_CACHE_HOME: "/v/xca" } })).toBe("/v/xca");
  expect(resolveXdgCacheHome({ env: { HOME: "/v/h", XDG_CACHE_HOME: "rel" } })).toBe("/v/h/.cache");

  expect(resolvePrivateGitleaksConfigFile({ env: { HOME: "/v/h", ORCA_HOME: "/iso" } })).toBe(
    `/v/h/.config/orca-board/${PRIVATE_GITLEAKS_CONFIG_FILE_NAME}`,
  );
  expect(
    resolvePrivateGitleaksConfigFile({ env: { HOME: "/v/h", XDG_CONFIG_HOME: "/v/xc" } }),
  ).toBe(`/v/xc/orca-board/${PRIVATE_GITLEAKS_CONFIG_FILE_NAME}`);

  expect(getDefaultAppDirSegments("config")).toEqual([".config", "orca-board"]);
  expect(getDefaultAppDirSegments("data")).toEqual([".local", "share", "orca-board"]);
  expect(getDefaultAppDirSegments("state")).toEqual([".local", "state", "orca-board"]);
  expect(formatRemoteDefaultPath("config")).toBe("$HOME/.config/orca-board");
  expect(formatRemoteDefaultPath("config", { subpaths: ["config.toml"] })).toBe(
    "$HOME/.config/orca-board/config.toml",
  );
  expect(formatRemoteDefaultPath("data")).toBe("$HOME/.local/share/orca-board");
  expect(formatRemoteDefaultPath("state", { homePrefix: "~", subpaths: ["roles"] })).toBe(
    "~/.local/state/orca-board/roles",
  );
});

it("resolves account-level shims install dir, legacy shims dir, and default app dirs ignoring ORCA_HOME", () => {
  const isoEnv = {
    HOME: "/v/h",
    XDG_CONFIG_HOME: "/v/xc",
    XDG_DATA_HOME: "/v/xd",
    XDG_STATE_HOME: "/v/xs",
    ORCA_HOME: "/v/iso",
    ORCA_DATA_DIR: "/v/override-data",
    ORCA_STATE_DIR: "/v/override-state",
  };
  expect(resolveShimsInstallDir({ env: isoEnv })).toBe("/v/xd/orca-board-shims");
  expect(resolveLegacyShimsInstallDir({ env: isoEnv })).toBe("/v/xd/orca-board/shims");
  expect(resolveDefaultAppDirs({ env: isoEnv })).toEqual({
    configDir: "/v/xc/orca-board",
    dataDir: "/v/xd/orca-board",
    stateDir: "/v/xs/orca-board",
  });

  const relEnv = {
    HOME: "/v/h",
    XDG_CONFIG_HOME: "rel-cfg",
    XDG_DATA_HOME: "rel-data",
    XDG_STATE_HOME: "rel-state",
  };
  expect(resolveShimsInstallDir({ env: relEnv })).toBe("/v/h/.local/share/orca-board-shims");
  expect(resolveLegacyShimsInstallDir({ env: relEnv })).toBe("/v/h/.local/share/orca-board/shims");
  expect(resolveDefaultAppDirs({ env: relEnv })).toEqual({
    configDir: "/v/h/.config/orca-board",
    dataDir: "/v/h/.local/share/orca-board",
    stateDir: "/v/h/.local/state/orca-board",
  });
});
