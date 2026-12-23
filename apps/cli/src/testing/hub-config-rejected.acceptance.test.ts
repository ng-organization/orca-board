// #342 验收预写：第 5 条（配置），命令工具一侧。#342 = 308-2 删中枢、快车道、合入门和中枢边界检查。
// 用户配置（config.toml）里写了已经删掉的段（[hub]、[isolation]、[front_gate]）时，orca 命令读配置的两个入口都报错，
// 报错文字里有这一段的段名和删掉这一段的意思（英文 remove / delete，或中文「删」）；没写时照常：
//   - 连后台的命令读配置用的 resolveCliConfig（data-location 验收里叫 connect）；
//   - orca serve（不真起后台，launchServer 换成记录参数的假实现；data-location 验收里叫 listen）。
// 另跑一条要连后台的命令，确认读配置就停下、不发请求。
// 后台一侧见 apps/server/src/testing/hub-config-rejected.acceptance.test.ts，两边用同一组配置。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, createDefaultCliDeps, resolveCliConfig, runOrcaCli, type ServerLaunchSpec } from "../index.ts";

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
  const home = await mkdtemp(join(tmpdir(), "orca-342-config-cli-"));
  tempDirs.push(home);
  if (configToml !== null) {
    const configDir = join(home, ".config", "orca-board");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.toml"), configToml, "utf8");
  }
  return { HOME: home };
}

type Outcome = { readonly kind: "ok" } | { readonly kind: "error"; readonly text: string };

async function connectOutcome(env: Readonly<Record<string, string>>): Promise<Outcome> {
  const deps = createDefaultCliDeps({ env, writeStdout: () => undefined, writeStderr: () => undefined });
  const res = await resolveCliConfig(deps);
  return res.ok ? { kind: "ok" } : { kind: "error", text: JSON.stringify(res.failure.envelope) };
}

async function serveOutcome(env: Readonly<Record<string, string>>): Promise<Outcome> {
  const launches: ServerLaunchSpec[] = [];
  let stderr = "";
  const deps = createDefaultCliDeps({
    env,
    writeStdout: () => undefined,
    writeStderr: (text) => {
      stderr += text;
    },
    launchServer: (spec) => {
      launches.push(spec);
      return Promise.resolve(0);
    },
  });
  const exitCode = await runOrcaCli(["serve"], deps);
  if (exitCode === CLI_EXIT_CODES.OK && launches.length === 1) return { kind: "ok" };
  return { kind: "error", text: `exit=${String(exitCode)} launched=${String(launches.length)}\n${stderr}` };
}

async function agentsListOutcome(env: Readonly<Record<string, string>>): Promise<{ readonly exitCode: number; readonly stderr: string; readonly requested: readonly string[] }> {
  const requested: string[] = [];
  let stderr = "";
  const deps = createDefaultCliDeps({
    env,
    writeStdout: () => undefined,
    writeStderr: (text) => {
      stderr += text;
    },
    fetchImpl: (input) => {
      requested.push(input.url);
      return Promise.reject(new Error("network is not expected"));
    },
  });
  const exitCode = await runOrcaCli(["agents", "list"], deps);
  return { exitCode, stderr, requested };
}

// 被拦下的样子：报错、报错文字里点名这一段、写明删掉这一段。
function rejectionOf(outcome: Outcome, section: string): { readonly failed: boolean; readonly namesSection: boolean; readonly saysDelete: boolean } {
  const text = outcome.kind === "error" ? outcome.text : "";
  return { failed: outcome.kind === "error", namesSection: text.includes(section), saysDelete: SAYS_DELETE_RE.test(text) };
}

function errorText(outcome: Outcome): string {
  return outcome.kind === "error" ? outcome.text : "(no error)";
}

const REJECTED = { failed: true, namesSection: true, saysDelete: true };

describe("criterion 5: orca commands reading config.toml", () => {
  it.each(WITH_REMOVED_SECTION)("criterion 5: $name makes config reading for orca commands fail, naming $section and saying to delete it", async (c) => {
    const outcome = await connectOutcome(await envWithConfig(c.configToml));
    expect(rejectionOf(outcome, c.section), errorText(outcome)).toEqual(REJECTED);
  });

  it.each(WITH_REMOVED_SECTION)("criterion 5: $name makes orca serve fail without launching, naming $section and saying to delete it", async (c) => {
    const outcome = await serveOutcome(await envWithConfig(c.configToml));
    expect(rejectionOf(outcome, c.section), errorText(outcome)).toEqual(REJECTED);
  });

  it.each(WITH_REMOVED_SECTION)("$name stops orca agents list before it contacts the backend", async (c) => {
    const { exitCode, stderr, requested } = await agentsListOutcome(await envWithConfig(c.configToml));
    expect(exitCode, stderr).not.toBe(CLI_EXIT_CODES.OK);
    expect(stderr).toContain(c.section);
    expect(stderr).toMatch(SAYS_DELETE_RE);
    expect(requested).toEqual([]);
  });

  it.each(WITHOUT_REMOVED_SECTION)("criterion 5: $name works as before for orca commands and orca serve", async (c) => {
    const env = await envWithConfig(c.configToml);
    expect({ connect: await connectOutcome(env), serve: await serveOutcome(env) }).toEqual({
      connect: { kind: "ok" },
      serve: { kind: "ok" },
    });
  });
});
