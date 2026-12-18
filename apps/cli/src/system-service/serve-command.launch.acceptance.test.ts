// #188 验收预写：命令工具读配置的入口和 `orca serve` 拼给后台的环境（D3、D4、D8）。
// 期望端口与 apps/server/src/adapters/data-location.acceptance.test.ts 里后台对同一根目录算出的相同。
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  createDefaultCliDeps,
  resolveCliConfig,
  runOrcaCli,
  type ServerLaunchSpec,
} from "../index.ts";

const HOME_A = "/orca-acceptance/home";
const ISO_A_PORT = 19887;
const ISO_B_PORT = 25743;

interface ServeOutcome {
  readonly exitCode: number;
  readonly launch: ServerLaunchSpec | undefined;
}

async function serveWith(env: Readonly<Record<string, string>>, args: readonly string[]): Promise<ServeOutcome> {
  const launches: ServerLaunchSpec[] = [];
  const deps = createDefaultCliDeps({
    env,
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    launchServer: (spec) => {
      launches.push(spec);
      return Promise.resolve(0);
    },
  });
  const exitCode = await runOrcaCli(["serve", ...args], deps);
  return { exitCode, launch: launches[0] };
}

function launchSummary(out: ServeOutcome): Record<string, unknown> {
  return {
    exitCode: out.exitCode,
    port: out.launch?.port,
    orcaHome: out.launch?.env["ORCA_HOME"],
    orcaPortIsAbsentOrSame: out.launch !== undefined && [undefined, String(out.launch.port)].includes(out.launch.env["ORCA_PORT"]),
  };
}

async function connectWith(env: Readonly<Record<string, string>>, orcaHomeOverride?: string): Promise<Record<string, unknown>> {
  const deps = createDefaultCliDeps({ env, writeStdout: () => undefined, writeStderr: () => undefined });
  const res = await resolveCliConfig({ ...deps, ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}) });
  return res.ok
    ? { ok: true, port: res.config.port, isolated: res.config.paths.isolated, configDir: res.config.paths.configDir, apiBaseUrl: res.config.apiBaseUrl }
    : { ok: false, code: res.failure.envelope.error.code, detailKey: res.failure.envelope.error.detailKey };
}

it('D3: ORCA_HOME=/iso/a plus --orca-home "   " via orca serve hands the backend ORCA_HOME=/iso/a and its isolated port', async () => {
  const out = await serveWith({ HOME: HOME_A, ORCA_HOME: "/iso/a" }, ["--orca-home", "   "]);
  expect(launchSummary(out)).toEqual({ exitCode: CLI_EXIT_CODES.OK, port: ISO_A_PORT, orcaHome: "/iso/a", orcaPortIsAbsentOrSame: true });
});

it('D3: ORCA_HOME=/iso/a plus --orca-home "   " resolves the isolated /iso/a config for orca commands too', async () => {
  expect(await connectWith({ HOME: HOME_A, ORCA_HOME: "/iso/a" }, "   ")).toEqual({
    ok: true,
    port: ISO_A_PORT,
    isolated: true,
    configDir: "/iso/a/config",
    apiBaseUrl: `http://127.0.0.1:${String(ISO_A_PORT)}/api`,
  });
});

it('D3: a relative --orca-home " rel-iso " reaches the backend as a trimmed absolute path', async () => {
  const out = await serveWith({ HOME: HOME_A }, ["--orca-home", " rel-iso "]);
  expect(out.exitCode).toBe(CLI_EXIT_CODES.OK);
  expect(out.launch?.env["ORCA_HOME"]).toBe(resolve("rel-iso"));
});

it('D4: --orca-home " /iso/b " via orca serve uses the same port the backend derives for /iso/b', async () => {
  const out = await serveWith({ HOME: HOME_A }, ["--orca-home", " /iso/b "]);
  expect(launchSummary(out)).toEqual({ exitCode: CLI_EXIT_CODES.OK, port: ISO_B_PORT, orcaHome: "/iso/b", orcaPortIsAbsentOrSame: true });
});

it('D4: --orca-home " /iso/b " gives orca commands the same port the backend derives for /iso/b', async () => {
  expect(await connectWith({ HOME: HOME_A }, " /iso/b ")).toEqual({
    ok: true,
    port: ISO_B_PORT,
    isolated: true,
    configDir: "/iso/b/config",
    apiBaseUrl: `http://127.0.0.1:${String(ISO_B_PORT)}/api`,
  });
});

it("D8: ORCA_API_PREFIX is no longer read: orca commands always talk to /api", async () => {
  const results = [
    await connectWith({ HOME: HOME_A, ORCA_API_PREFIX: "/v2" }),
    await connectWith({ HOME: HOME_A, ORCA_API_PREFIX: "no-leading-slash" }),
  ];
  const expected = { ok: true, port: 47821, isolated: false, configDir: `${HOME_A}/.config/orca-board`, apiBaseUrl: "http://127.0.0.1:47821/api" };
  expect(results).toEqual([expected, expected]);
});

it("D8: orca serve never hands ORCA_API_PREFIX to the backend, set or not", async () => {
  const withPrefix = await serveWith({ HOME: HOME_A, ORCA_API_PREFIX: "/v2" }, []);
  const withoutPrefix = await serveWith({ HOME: HOME_A }, []);
  expect([withPrefix.exitCode, withoutPrefix.exitCode]).toEqual([CLI_EXIT_CODES.OK, CLI_EXIT_CODES.OK]);
  expect(Object.keys(withPrefix.launch?.env ?? {})).not.toContain("ORCA_API_PREFIX");
  expect(Object.keys(withoutPrefix.launch?.env ?? {})).not.toContain("ORCA_API_PREFIX");
});
