import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  parseSystemdEnvFile,
  runOrcaCli,
  type CommandExecResult,
  type ServicePlatformAdapter,
} from "../index.ts";

const SERVER_ENTRY = "/orca-acceptance/server/index.js";
const OK_RESULT: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function fakeSystemdCommand(args: readonly string[], state: { active: boolean }): CommandExecResult {
  const sub = args[1];
  if (sub === "start" || sub === "restart") {
    state.active = true;
    return OK_RESULT;
  }
  if (sub === "show") {
    const lines = state.active ? "ActiveState=active\nSubState=running\nMainPID=4242" : "ActiveState=inactive\nSubState=dead\nMainPID=0";
    return { ...OK_RESULT, stdout: `LoadState=loaded\n${lines}\nUnitFileState=enabled\nExecMainStatus=0\n` };
  }
  if (sub === "is-active") return { ...OK_RESULT, exitCode: state.active ? 0 : 3 };
  return OK_RESULT;
}

function createFakeLinuxPlatform(): { readonly files: Map<string, string>; readonly adapter: ServicePlatformAdapter } {
  const files = new Map<string, string>([[SERVER_ENTRY, ""]]);
  const state = { active: false };
  let now = 1_700_000_000_000;
  const adapter: ServicePlatformAdapter = {
    platform: "linux",
    execPath: "/usr/bin/node",
    getUid: () => 501,
    runCommand: (bin, args) => Promise.resolve(bin === "loginctl" ? { ...OK_RESULT, stdout: "Linger=yes\n" } : fakeSystemdCommand(args, state)),
    writeFileAtomic: (filePath, content) => {
      files.set(filePath, content);
      return Promise.resolve();
    },
    readFileIfExists: (filePath) => Promise.resolve(files.get(filePath) ?? null),
    removeFileIfExists: (filePath) => Promise.resolve(files.delete(filePath)),
    fileExists: (filePath) => Promise.resolve(files.has(filePath)),
    fetchImpl: () =>
      state.active
        ? Promise.resolve(new Response(JSON.stringify({ ok: true, pid: 4242, contractVersion: "acceptance" }), { status: 200, headers: { "content-type": "application/json" } }))
        : Promise.reject(new Error("ECONNREFUSED")),
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    nowMs: () => now,
  };
  return { files, adapter };
}

async function installAndReadServiceEnv(env: Readonly<Record<string, string>>): Promise<{ readonly exitCode: number; readonly serviceEnv: Readonly<Record<string, string>> }> {
  const platform = createFakeLinuxPlatform();
  let stdout = "";
  const deps = createDefaultCliDeps({
    env: { ...env, ORCA_SERVER_ENTRY: SERVER_ENTRY },
    writeStdout: (t) => {
      stdout += t;
    },
    writeStderr: () => undefined,
    serviceAdapter: platform.adapter,
  });
  const exitCode = await runOrcaCli(["service", "install", "--name", "orca-acceptance"], deps);
  const envFile = exitCode === CLI_EXIT_CODES.OK ? parseJson(stdout, z.object({ envFile: z.string() })).envFile : "";
  return { exitCode, serviceEnv: parseSystemdEnvFile(platform.files.get(envFile) ?? "") };
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orca-acceptance-service-"));
  tempDirs.push(home);
  return home;
}

it("D5: installing the service does not write relative XDG dirs into the service environment", async () => {
  const home = await makeHome();
  const out = await installAndReadServiceEnv({ HOME: home, XDG_CONFIG_HOME: "cfg", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state" });
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(Object.keys(out.serviceEnv).filter((k) => k.startsWith("XDG_"))).toEqual([]);
});

it("D5: installing the service writes ORCA_DATA_DIR / ORCA_STATE_DIR / ORCA_LOG_DIR as absolute paths", async () => {
  const home = await makeHome();
  const out = await installAndReadServiceEnv({ HOME: home, ORCA_DATA_DIR: "rel-data", ORCA_STATE_DIR: " rel-state ", ORCA_LOG_DIR: "rel-log" });
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect({
    ORCA_DATA_DIR: out.serviceEnv["ORCA_DATA_DIR"],
    ORCA_STATE_DIR: out.serviceEnv["ORCA_STATE_DIR"],
    ORCA_LOG_DIR: out.serviceEnv["ORCA_LOG_DIR"],
  }).toEqual({ ORCA_DATA_DIR: resolve("rel-data"), ORCA_STATE_DIR: resolve("rel-state"), ORCA_LOG_DIR: resolve("rel-log") });
});

it("D5: absolute XDG dirs still reach the service environment", async () => {
  const home = await makeHome();
  const xdg = { XDG_CONFIG_HOME: join(home, "xc"), XDG_DATA_HOME: join(home, "xd"), XDG_STATE_HOME: join(home, "xs") };
  const out = await installAndReadServiceEnv({ HOME: home, ...xdg });
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect({
    XDG_CONFIG_HOME: out.serviceEnv["XDG_CONFIG_HOME"],
    XDG_DATA_HOME: out.serviceEnv["XDG_DATA_HOME"],
    XDG_STATE_HOME: out.serviceEnv["XDG_STATE_HOME"],
  }).toEqual(xdg);
});
