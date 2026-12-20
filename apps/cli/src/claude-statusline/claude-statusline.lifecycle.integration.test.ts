import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  installClaudeStatusline,
  resolveInstallPaths,
  resolveRuntimePaths,
} from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { runClaudeStatuslineSetupCheck } from "./claude-statusline-checks.ts";

const createdDirs: string[] = [];

function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), "orca-statusline-reg-"));
  createdDirs.push(root);
  const homeDir = join(root, "home");
  const orcaHome = join(root, "orca");
  const claudeConfigDir = join(root, "claude");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(orcaHome, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  const env = { PATH: "" };
  const installPaths = resolveInstallPaths({ env, homeDir, orcaHomeOverride: orcaHome });
  const runtimePaths = resolveRuntimePaths({ env, homeDir, orcaHomeOverride: orcaHome });
  mkdirSync(join(installPaths.installRoot, "current"), { recursive: true });
  return { root, homeDir, orcaHome, claudeConfigDir, env, installPaths, runtimePaths };
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("dangling symlink settings.json writes to target path and preserves symlink", async () => {
  const w = makeWorld();
  const targetDir = join(w.root, "dotfiles");
  const targetFile = join(targetDir, "settings.json");
  const settingsLink = join(w.claudeConfigDir, "settings.json");
  symlinkSync(join("..", "dotfiles", "settings.json"), settingsLink);

  const outcome = await installClaudeStatusline({
    installPaths: w.installPaths,
    runtimePaths: w.runtimePaths,
    env: w.env,
    homeDir: w.homeDir,
    orcaHomeOverride: w.orcaHome,
    claudeConfigDirOverride: w.claudeConfigDir,
  });

  expect(outcome).toEqual({ status: "pass", code: "installed", changed: true });
  expect(lstatSync(settingsLink).isSymbolicLink()).toBe(true);
  expect(readlinkSync(settingsLink)).toBe(join("..", "dotfiles", "settings.json"));
  expect(existsSync(targetFile)).toBe(true);
  const parsed = parseJson(
    readFileSync(targetFile, "utf8"),
    z.object({ statusLine: z.object({ type: z.literal("command"), command: z.string().min(1) }) }),
  );
  expect(parsed.statusLine.command).toContain(w.installPaths.claudeStatuslineWrapperFile);
});

it("non-object settings.json is rejected by Zod schema as invalid_json", async () => {
  const w = makeWorld();
  writeFileSync(join(w.claudeConfigDir, "settings.json"), "[]", "utf8");
  const confirmInstall = vi.fn(() => Promise.resolve(true));

  const outcome = await installClaudeStatusline({
    installPaths: w.installPaths,
    runtimePaths: w.runtimePaths,
    env: w.env,
    homeDir: w.homeDir,
    orcaHomeOverride: w.orcaHome,
    claudeConfigDirOverride: w.claudeConfigDir,
    confirmInstall,
  });

  expect(outcome).toMatchObject({ status: "warn", code: "invalid_json" });
  expect(confirmInstall).not.toHaveBeenCalled();
});

it("interactive confirm prompt is skipped when no settings change is needed", async () => {
  const w = makeWorld();
  rmSync(join(w.installPaths.installRoot, "current"), { recursive: true, force: true });
  const confirmPrompt = vi.fn(() => Promise.resolve(true));
  const check = await runClaudeStatuslineSetupCheck({
    installPaths: w.installPaths,
    runtimePaths: w.runtimePaths,
    env: w.env,
    homeDir: w.homeDir,
    orcaHomeOverride: w.orcaHome,
    claudeConfigDirOverride: w.claudeConfigDir,
    isInteractiveTty: true,
    nonInteractive: false,
    confirmPrompt,
    translator: (key) => key,
  });

  expect(check.status).toBe("not_applicable");
  expect(confirmPrompt).not.toHaveBeenCalled();
});
