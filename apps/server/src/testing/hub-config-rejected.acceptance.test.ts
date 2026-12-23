// #342 验收预写：第 5 条（配置），后台一侧。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
// 用户配置（config.toml）里写了已经删掉的段（[hub]、[isolation]、[front_gate]）时，后台读配置的入口 loadServerConfig
// （startServer 启动时用的就是它）报配置错误，报错文字里有这一段的段名和删掉这一段的意思（英文 remove / delete，或中文「删」）；没写时照常。
// 命令工具一侧见 apps/cli/src/testing/hub-config-rejected.acceptance.test.ts，两边用同一组配置。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigValidationError, loadServerConfig } from "../index.ts";

const WITH_REMOVED_SECTION = [
  { section: "[hub]", name: "[hub] with a key", configToml: "[hub]\nstuck_alarm_minutes = 45\n" },
  { section: "[hub]", name: "empty [hub] header", configToml: "[hub]\n" },
  { section: "[hub]", name: "[hub] after other sections", configToml: "[server]\nport = 50124\n\n[hub]\nstuck_alarm_minutes = 45\n" },
  { section: "[isolation]", name: "[isolation] with a key", configToml: '[isolation]\nmachine = "m2"\n' },
  { section: "[isolation]", name: "empty [isolation] header", configToml: "[isolation]\n" },
  { section: "[isolation]", name: "[isolation] after other sections", configToml: '[server]\nport = 50124\n\n[isolation]\nmachine = "m2"\n' },
  { section: "[front_gate]", name: "[front_gate] with a key", configToml: "[front_gate]\nmax_push_commits = 50\n" },
  { section: "[front_gate]", name: "empty [front_gate] header", configToml: "[front_gate]\n" },
  {
    section: "[front_gate]",
    name: "[front_gate] between other sections",
    configToml: '[server]\nport = 50124\n\n[front_gate]\nprotected_branches = ["main"]\n\n[herdr]\nreconnect_initial_ms = 600\n',
  },
];
const WITHOUT_REMOVED_SECTION = [
  { name: "no config file", configToml: null },
  { name: "config without removed sections", configToml: "[server]\nport = 50124\n\n[herdr]\nreconnect_initial_ms = 600\n" },
];
const SAYS_DELETE_RE = /\b(?:remove|delete)\b|删/iu;

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function envWithConfig(configToml: string | null): Promise<Record<string, string>> {
  const home = await mkdtemp(join(tmpdir(), "orca-342-config-server-"));
  tempDirs.push(home);
  if (configToml !== null) {
    const configDir = join(home, ".config", "orca-board");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.toml"), configToml, "utf8");
  }
  return { HOME: home };
}

function loadOutcome(env: Readonly<Record<string, string>>): { readonly kind: "ok" } | { readonly kind: "config-error"; readonly text: string } {
  try {
    loadServerConfig({ env });
    return { kind: "ok" };
  } catch (err: unknown) {
    if (err instanceof ConfigValidationError) return { kind: "config-error", text: `${err.message}\n${JSON.stringify(err.issues)}` };
    throw err;
  }
}

describe("criterion 5: backend reading config.toml", () => {
  it.each(WITH_REMOVED_SECTION)("criterion 5: $name is a config error that names $section and says to delete that section", async (c) => {
    const outcome = loadOutcome(await envWithConfig(c.configToml));
    expect(outcome.kind).toBe("config-error");
    const text = outcome.kind === "config-error" ? outcome.text : "";
    expect(text).toContain(c.section);
    expect(text).toMatch(SAYS_DELETE_RE);
  });

  it.each(WITHOUT_REMOVED_SECTION)("criterion 5: $name loads as before", async (c) => {
    expect(loadOutcome(await envWithConfig(c.configToml))).toEqual({ kind: "ok" });
  });
});
