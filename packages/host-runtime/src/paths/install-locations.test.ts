import { expect, it } from "vitest";
import { ORCA_INSTALL_ROOT_ENV, resolveInstallPaths } from "./install-locations.ts";

it("resolves normal-mode defaults from XDG_DATA_HOME and HOME when ORCA_HOME is unset", () => {
  const defaultPaths = resolveInstallPaths({
    env: {
      HOME: "/virtual/home",
    },
  });
  expect(defaultPaths).toEqual({
    isolated: false,
    orcaHomeRoot: null,
    installRoot: "/virtual/home/.local/share/orca-board",
    binDir: "/virtual/home/.local/bin",
    launcherFile: "/virtual/home/.local/bin/orca",
    shimsDir: "/virtual/home/.local/share/orca-board-shims",
    gitShimFile: "/virtual/home/.local/bin/git",
    ghShimFile: "/virtual/home/.local/bin/gh",
    claudeStatuslineWrapperFile: "/virtual/home/.local/bin/orca-claude-statusline",
  });

  const xdgPaths = resolveInstallPaths({
    env: {
      HOME: "/virtual/home",
      XDG_DATA_HOME: "/virtual/xdg-data",
    },
  });
  expect(xdgPaths.installRoot).toBe("/virtual/xdg-data/orca-board");
  expect(xdgPaths.binDir).toBe("/virtual/home/.local/bin");
  expect(xdgPaths.launcherFile).toBe("/virtual/home/.local/bin/orca");
  expect(xdgPaths.shimsDir).toBe("/virtual/xdg-data/orca-board-shims");
  expect(xdgPaths.gitShimFile).toBe("/virtual/home/.local/bin/git");
  expect(xdgPaths.ghShimFile).toBe("/virtual/home/.local/bin/gh");
  expect(xdgPaths.claudeStatuslineWrapperFile).toBe(
    "/virtual/home/.local/bin/orca-claude-statusline",
  );
});

it("honors absolute ORCA_INSTALL_ROOT and ignores relative ORCA_INSTALL_ROOT or XDG_DATA_HOME", () => {
  const overridden = resolveInstallPaths({
    env: {
      HOME: "/virtual/home",
      XDG_DATA_HOME: "/virtual/xdg-data",
      [ORCA_INSTALL_ROOT_ENV]: "/opt/custom-orca-install",
    },
  });
  expect(overridden.isolated).toBe(false);
  expect(overridden.installRoot).toBe("/opt/custom-orca-install");
  expect(overridden.binDir).toBe("/virtual/home/.local/bin");
  expect(overridden.shimsDir).toBe("/virtual/xdg-data/orca-board-shims");

  const relativeIgnored = resolveInstallPaths({
    env: {
      HOME: "/virtual/home",
      XDG_DATA_HOME: "relative/xdg-data",
      [ORCA_INSTALL_ROOT_ENV]: "relative/install-root",
    },
  });
  expect(relativeIgnored.installRoot).toBe("/virtual/home/.local/share/orca-board");
  expect(relativeIgnored.shimsDir).toBe("/virtual/home/.local/share/orca-board-shims");
});

it("anchors install, bin, and shims paths under ORCA_HOME in isolated mode", () => {
  const isolated = resolveInstallPaths({
    env: {
      HOME: "/virtual/home",
      XDG_DATA_HOME: "/virtual/xdg-data",
      ORCA_HOME: "/virtual/orca-home",
    },
  });
  expect(isolated).toEqual({
    isolated: true,
    orcaHomeRoot: "/virtual/orca-home",
    installRoot: "/virtual/orca-home/install",
    binDir: "/virtual/orca-home/bin",
    launcherFile: "/virtual/orca-home/bin/orca",
    shimsDir: "/virtual/orca-home/shims",
    gitShimFile: "/virtual/orca-home/bin/git",
    ghShimFile: "/virtual/orca-home/bin/gh",
    claudeStatuslineWrapperFile: "/virtual/orca-home/bin/orca-claude-statusline",
  });
});
