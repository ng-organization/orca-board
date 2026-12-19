// #188 验收预写：命令工具一侧。下面三张期望表与 apps/server/src/adapters/data-location.acceptance.test.ts
// 里的逐字相同；两个程序不能互相引用，所以同一张表在两边各断言一次，两边都必须等于这里写的正确结果。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CLI_DETAIL_I18N_KEYS,
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  resolveCliConfig,
  runOrcaCli,
  type CliFailure,
  type ServerLaunchSpec,
} from "../index.ts";

// ---- 期望表开始（两边逐字相同） ----
const HOME_A = "/orca-acceptance/home";
const XDG_ABS = "/orca-acceptance/xdg-config";
const ISO_A_PORT = 19887;
const ISO_B_PORT = 25743;

interface LocationExpectation {
  readonly isolated: boolean;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly logDir: string;
}

interface LocationCase {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  readonly expected: LocationExpectation;
}

function plainDirs(home: string, configBase = `${home}/.config`): LocationExpectation {
  const stateDir = `${home}/.local/state/orca-board`;
  return {
    isolated: false,
    configDir: `${configBase}/orca-board`,
    dataDir: `${home}/.local/share/orca-board`,
    stateDir,
    logDir: `${stateDir}/logs`,
  };
}

function isolatedDirs(root: string): LocationExpectation {
  return {
    isolated: true,
    configDir: `${root}/config`,
    dataDir: `${root}/data`,
    stateDir: `${root}/state`,
    logDir: `${root}/state/logs`,
  };
}

const LOCATION_CASES: readonly LocationCase[] = [
  { name: "D1 relative XDG_CONFIG_HOME=cfg is ignored", env: { HOME: HOME_A, XDG_CONFIG_HOME: "cfg" }, expected: plainDirs(HOME_A) },
  { name: "D1 relative XDG_DATA_HOME=data is ignored", env: { HOME: HOME_A, XDG_DATA_HOME: "data" }, expected: plainDirs(HOME_A) },
  { name: "D1 relative XDG_STATE_HOME=state is ignored", env: { HOME: HOME_A, XDG_STATE_HOME: "state" }, expected: plainDirs(HOME_A) },
  {
    name: "D1 absolute XDG dirs are used",
    env: { HOME: HOME_A, XDG_CONFIG_HOME: "/orca-acceptance/xc", XDG_DATA_HOME: "/orca-acceptance/xd", XDG_STATE_HOME: "/orca-acceptance/xs" },
    expected: { isolated: false, configDir: "/orca-acceptance/xc/orca-board", dataDir: "/orca-acceptance/xd/orca-board", stateDir: "/orca-acceptance/xs/orca-board", logDir: "/orca-acceptance/xs/orca-board/logs" },
  },
  { name: 'D2 HOME="" falls back to the system account home', env: { HOME: "", XDG_CONFIG_HOME: XDG_ABS }, expected: plainDirs("{SYS}", XDG_ABS) },
  { name: 'D2 HOME="   " falls back to the system account home', env: { HOME: "   ", XDG_CONFIG_HOME: XDG_ABS }, expected: plainDirs("{SYS}", XDG_ABS) },
  { name: "D2 HOME=rel falls back to the system account home", env: { HOME: "rel", XDG_CONFIG_HOME: XDG_ABS }, expected: plainDirs("{SYS}", XDG_ABS) },
  { name: "D2 unset HOME falls back to the system account home", env: { XDG_CONFIG_HOME: XDG_ABS }, expected: plainDirs("{SYS}", XDG_ABS) },
  { name: "D2 absolute HOME is used", env: { HOME: HOME_A }, expected: plainDirs(HOME_A) },
  { name: "D3 ORCA_HOME=/iso/a is isolated", env: { HOME: HOME_A, ORCA_HOME: "/iso/a" }, expected: isolatedDirs("/iso/a") },
  { name: "D3 ORCA_HOME with spaces is trimmed", env: { HOME: HOME_A, ORCA_HOME: "  /iso/a  " }, expected: isolatedDirs("/iso/a") },
  { name: "D3 blank ORCA_HOME counts as unset", env: { HOME: HOME_A, ORCA_HOME: "   " }, expected: plainDirs(HOME_A) },
  { name: "D3 relative ORCA_HOME becomes absolute", env: { HOME: HOME_A, ORCA_HOME: "rel-iso" }, expected: isolatedDirs("{CWD}/rel-iso") },
  { name: "D5 relative ORCA_DATA_DIR becomes absolute", env: { HOME: HOME_A, ORCA_HOME: "/iso/a", ORCA_DATA_DIR: "rel-data" }, expected: { ...isolatedDirs("/iso/a"), dataDir: "{CWD}/rel-data" } },
  {
    name: "D5 relative ORCA_STATE_DIR becomes absolute",
    env: { HOME: HOME_A, ORCA_HOME: "/iso/a", ORCA_STATE_DIR: "rel-state" },
    expected: { ...isolatedDirs("/iso/a"), stateDir: "{CWD}/rel-state", logDir: "{CWD}/rel-state/logs" },
  },
  { name: "D5 relative ORCA_LOG_DIR becomes absolute", env: { HOME: HOME_A, ORCA_HOME: "/iso/a", ORCA_LOG_DIR: " rel-log " }, expected: { ...isolatedDirs("/iso/a"), logDir: "{CWD}/rel-log" } },
  { name: "D5 relative ORCA_DATA_DIR becomes absolute outside isolation", env: { HOME: HOME_A, ORCA_DATA_DIR: "rel-data" }, expected: { ...plainDirs(HOME_A), dataDir: "{CWD}/rel-data" } },
];

type PortOutcome = number | "config-error";

interface PortCase {
  readonly name: string;
  readonly env: Readonly<Record<string, string>>;
  readonly configToml: string | null;
  readonly listen: PortOutcome;
  readonly connect: PortOutcome | "not-checked";
}

const PORT_CASES: readonly PortCase[] = [
  { name: "D6 ORCA_PORT=0: listen on a random port, connecting is a config error", env: { HOME: HOME_A, ORCA_PORT: "0" }, configToml: null, listen: 0, connect: "config-error" },
  { name: "D6 ORCA_PORT=047821 is a config error", env: { HOME: HOME_A, ORCA_PORT: "047821" }, configToml: null, listen: "config-error", connect: "config-error" },
  { name: "D6 ORCA_PORT=65536 is a config error", env: { HOME: HOME_A, ORCA_PORT: "65536" }, configToml: null, listen: "config-error", connect: "config-error" },
  { name: "D6 ORCA_PORT=50123 is used", env: { HOME: HOME_A, ORCA_PORT: "50123" }, configToml: null, listen: 50123, connect: 50123 },
  { name: "D6 config server.port = 0 listens on a random port", env: { HOME: "{TMP}" }, configToml: "[server]\nport = 0\n", listen: 0, connect: "not-checked" },
  { name: "D6 config server.port = 047821 is a config error", env: { HOME: "{TMP}" }, configToml: "[server]\nport = 047821\n", listen: "config-error", connect: "config-error" },
  { name: "D6 config server.port = 50124 is used", env: { HOME: "{TMP}" }, configToml: "[server]\nport = 50124\n", listen: 50124, connect: 50124 },
  { name: "D6 ORCA_PORT beats config server.port", env: { HOME: "{TMP}", ORCA_PORT: "50125" }, configToml: "[server]\nport = 50124\n", listen: 50125, connect: 50125 },
  { name: "D6 default port without overrides", env: { HOME: HOME_A }, configToml: null, listen: 47821, connect: 47821 },
  { name: "D4 isolated port for ORCA_HOME=/iso/a", env: { HOME: HOME_A, ORCA_HOME: "/iso/a" }, configToml: null, listen: ISO_A_PORT, connect: ISO_A_PORT },
  { name: 'D4 isolated port for ORCA_HOME=" /iso/b "', env: { HOME: HOME_A, ORCA_HOME: " /iso/b " }, configToml: null, listen: ISO_B_PORT, connect: ISO_B_PORT },
  { name: "D4 ORCA_PORT beats the isolated port", env: { HOME: HOME_A, ORCA_HOME: "/iso/b", ORCA_PORT: "50126" }, configToml: null, listen: 50126, connect: 50126 },
];

interface ConfigCase {
  readonly name: string;
  readonly configToml: string;
  readonly outcome: "ok" | "config-error";
  readonly checkConnect: boolean;
}

const CONFIG_CASES: readonly ConfigCase[] = [
  { name: "D7 [providers] is accepted", configToml: "[providers.agy]\nenabled = false\n", outcome: "ok", checkConnect: true },
  { name: "D7 server.port = 0 is accepted", configToml: "[server]\nport = 0\n", outcome: "ok", checkConnect: false },
  { name: "criterion 2 shared [herdr] format: wrong type rejected", configToml: '[herdr]\nreconnect_initial_ms = "fast"\n', outcome: "config-error", checkConnect: true },
  { name: "criterion 2 shared [herdr] format: reconnect_max_ms < reconnect_initial_ms rejected", configToml: "[herdr]\nreconnect_max_ms = 100\n", outcome: "config-error", checkConnect: true },
  { name: "criterion 2 shared [logging] format: out of range rejected", configToml: "[logging]\nring_buffer_size = 1\n", outcome: "config-error", checkConnect: true },
  { name: "criterion 2 shared models format: unknown role rejected", configToml: '[[models]]\nrole = "Not A Role!"\nprovider = "agy"\nmodel = "m"\n', outcome: "config-error", checkConnect: true },
  { name: "criterion 2 shared [server] format: non-loopback host rejected", configToml: '[server]\nhost = "0.0.0.0"\n', outcome: "config-error", checkConnect: true },
];
// ---- 期望表结束 ----

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function materialize(value: string, tmp: string): string {
  return value.replaceAll("{SYS}", userInfo().homedir).replaceAll("{CWD}", process.cwd()).replaceAll("{TMP}", tmp);
}

async function prepareEnv(env: Readonly<Record<string, string>>, configToml: string | null): Promise<Record<string, string>> {
  const tmp = await mkdtemp(join(tmpdir(), "orca-acceptance-cli-"));
  tempDirs.push(tmp);
  const out = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, materialize(v, tmp)]));
  if (configToml !== null) {
    const configDir = join(tmp, ".config", "orca-board");
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.toml"), configToml, "utf8");
  }
  return out;
}

const CONFIG_ERROR_DETAIL_KEYS: readonly string[] = [CLI_DETAIL_I18N_KEYS.INVALID_CONFIG, CLI_DETAIL_I18N_KEYS.INVALID_CONFIG_NO_LINE];
const ErrorEnvelopeSchema = z.object({ error: z.object({ code: z.string(), detailKey: z.string().optional() }) });

function classifyError(code: string, detailKey: string | undefined): string {
  return code === "INVALID_INPUT" && CONFIG_ERROR_DETAIL_KEYS.includes(detailKey ?? "") ? "config-error" : `other:${code}:${detailKey ?? ""}`;
}

function classifyFailure(failure: CliFailure): string {
  return classifyError(failure.envelope.error.code, failure.envelope.error.detailKey);
}

async function cliConnect(env: Readonly<Record<string, string>>): Promise<{ readonly port: number | string; readonly paths: LocationExpectation | null }> {
  const deps = createDefaultCliDeps({ env, writeStdout: () => undefined, writeStderr: () => undefined });
  const res = await resolveCliConfig(deps);
  if (!res.ok) return { port: classifyFailure(res.failure), paths: null };
  const p = res.config.paths;
  return { port: res.config.port, paths: { isolated: p.isolated, configDir: p.configDir, dataDir: p.dataDir, stateDir: p.stateDir, logDir: p.logDir } };
}

async function cliServe(env: Readonly<Record<string, string>>): Promise<number | string> {
  const launches: ServerLaunchSpec[] = [];
  let stderr = "";
  const deps = createDefaultCliDeps({
    env,
    writeStdout: () => undefined,
    writeStderr: (t) => {
      stderr += t;
    },
    launchServer: (spec) => {
      launches.push(spec);
      return Promise.resolve(0);
    },
  });
  const exitCode = await runOrcaCli(["serve"], deps);
  const launched = launches[0];
  if (launched !== undefined) return exitCode === CLI_EXIT_CODES.OK ? launched.port : `launched-but-exit-${String(exitCode)}`;
  const err = parseJson(stderr, ErrorEnvelopeSchema).error;
  return classifyError(err.code, err.detailKey);
}

describe("criterion 1 (D1 D2 D3 D5): command tool data locations match the shared table", () => {
  it.each(LOCATION_CASES)("$name", async (c) => {
    const env = await prepareEnv(c.env, null);
    const expected = Object.fromEntries(Object.entries(c.expected).map(([k, v]) => [k, typeof v === "string" ? materialize(v, "") : v]));
    expect((await cliConnect(env)).paths).toEqual(expected);
  });
});

describe("criterion 1 (D4 D6): command tool ports match the shared table (listen = orca serve, connect = orca commands)", () => {
  it.each(PORT_CASES)("$name", async (c) => {
    const env = await prepareEnv(c.env, c.configToml);
    const listen = await cliServe(env);
    const connect = c.connect === "not-checked" ? "not-checked" : (await cliConnect(env)).port;
    expect({ listen, connect }).toEqual({ listen: c.listen, connect: c.connect });
  });
});

describe("criterion 1 (D7) and criterion 2 (shared section format): command tool reads config.toml like the backend", () => {
  it.each(CONFIG_CASES)("$name", async (c) => {
    const env = await prepareEnv({ HOME: "{TMP}" }, c.configToml);
    const listen = await cliServe(env);
    const connect = c.checkConnect ? (await cliConnect(env)).port : "not-checked";
    const toOutcome = (v: number | string): string => (typeof v === "number" ? "ok" : v);
    expect({ listen: toOutcome(listen), connect: connect === "not-checked" ? connect : toOutcome(connect) }).toEqual({
      listen: c.outcome,
      connect: c.checkConnect ? c.outcome : "not-checked",
    });
  });
});
