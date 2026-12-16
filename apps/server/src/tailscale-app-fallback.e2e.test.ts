import { request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startServer, type RunningServer } from "./index.ts";

const GUI_ERROR_LINE =
  "The Tailscale GUI failed to start: Cannot run Tailscale GUI. Another instance is already running.";
const TEST_DNS_NAME = "m1.tailnet.example";

const CallArgsSchema = z.array(z.string());
const HealthResponseSchema = z.looseObject({
  ok: z.boolean(),
  tailscaleHost: z
    .looseObject({
      status: z.enum(["pending", "ready", "unavailable"]),
      reason: z.string().optional(),
    })
    .optional(),
});
const LogRecordSchema = z.looseObject({
  event: z.string().optional(),
  reason: z.string().optional(),
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function writeNodeWrapper(wrapperPath: string, jsPath: string, jsSource: string): void {
  writeFileSync(jsPath, jsSource, "utf8");
  const wrapper = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`;
  writeFileSync(wrapperPath, wrapper, { encoding: "utf8", mode: 0o755 });
  chmodSync(wrapperPath, 0o755);
}

function fakeTailscaleAppJs(callsFile: string, dnsName: string): string {
  return `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.TAILSCALE_BE_CLI !== "1") {
  process.stdout.write(${JSON.stringify(`${GUI_ERROR_LINE}\n`)});
  process.exit(0);
}
if (process.argv[2] === "status" && process.argv[3] === "--json") {
  process.stdout.write(JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "tailnet.example",
    CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [${JSON.stringify(dnsName)}],
    Self: { DNSName: ${JSON.stringify(`${dnsName}.`)} },
  }) + "\\n");
  process.exit(0);
}
if (process.argv[2] === "serve" && process.argv[3] === "status" && process.argv[4] === "--json") {
  process.stdout.write("{}\\n");
  process.exit(0);
}
process.exit(2);
`;
}

function fakeHcJs(): string {
  return `import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") process.exit(2);
const answers = {
  "hello": () => ({ core: { id: "local-core", name: "local-host" } }),
  "events.subscribe": () => ({ seq: 1, terminals: [] }),
  "terminal.list": () => ({ terminals: [], hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const m = JSON.parse(line);
  const a = answers[m.method];
  if (a !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: a() }) + "\\n");
});
`;
}

function readCalls(callsFile: string): readonly (readonly string[])[] {
  if (!existsSync(callsFile)) return [];
  return readFileSync(callsFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => parseJson(line, CallArgsSchema));
}

function hasInvalidJsonLog(logDir: string): boolean {
  if (!existsSync(logDir)) return false;
  for (const name of readdirSync(logDir).filter((file) => file.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(logDir, name), "utf8").split("\n")) {
      if (line.length === 0 || !line.includes("invalid_json")) continue;
      const rec = parseJson(line, LogRecordSchema);
      if (rec.reason === "invalid_json") return true;
    }
  }
  return false;
}

interface HarnessOptions {
  readonly installAppBin: boolean;
  readonly configBin?: string;
  readonly envBin?: string;
}

interface ServerHarness {
  readonly root: string;
  readonly server: RunningServer;
  readonly appBinPath: string;
  readonly installAppFake: () => void;
  readonly appCalls: () => readonly (readonly string[])[];
}

async function startIsolatedServer(options: HarnessOptions): Promise<ServerHarness> {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-app-660-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const orcaHome = join(root, "orca-home");
  const emptyPathDir = join(root, "empty-path");
  const distDir = join(root, "board-dist");
  const appDir = join(root, "fake-app");
  for (const dir of [join(orcaHome, "config"), emptyPathDir, distDir, appDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>shell 660</title>\n", "utf8");
  const callsFile = join(root, "app-calls.jsonl");
  const appBinPath = join(appDir, "tailscale");
  const installAppFake = (): void => {
    writeNodeWrapper(appBinPath, join(appDir, "tailscale.mjs"), fakeTailscaleAppJs(callsFile, TEST_DNS_NAME));
  };
  if (options.installAppBin) installAppFake();
  const tomlLines = ["[tailscale]", "refresh_seconds = 1"];
  if (options.configBin !== undefined) tomlLines.push(`bin = ${JSON.stringify(options.configBin)}`);
  writeFileSync(join(orcaHome, "config", "config.toml"), `${tomlLines.join("\n")}\n`, "utf8");
  const hcBin = join(root, "fake-hc");
  writeNodeWrapper(hcBin, join(root, "fake-hc.mjs"), fakeHcJs());
  const env: Record<string, string | undefined> = {
    PATH: emptyPathDir,
    ORCA_HOME: orcaHome,
    ORCA_PORT: "0",
    ORCA_HC_BIN: hcBin,
    ORCA_TAILSCALE_APP_BIN: appBinPath,
    ...(options.envBin !== undefined ? { ORCA_TAILSCALE_BIN: options.envBin } : {}),
    HC_SESSION: "isolated-tailscale-app-660",
    XDG_RUNTIME_DIR: join(root, "xdg-rt"),
    XDG_DATA_HOME: join(root, "xdg-data"),
  };
  const server = await startServer({ boardDistDir: distDir, configOptions: { env } });
  cleanups.push(() => server.stop());
  return { root, server, appBinPath, installAppFake, appCalls: () => readCalls(callsFile) };
}

function sendRequest(
  server: RunningServer,
  opts: { readonly host: string; readonly path: string; readonly headers?: Readonly<Record<string, string>> },
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path: opts.path,
        method: "GET",
        setHost: false,
        headers: { host: opts.host, ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.once("error", rejectPromise);
    req.end();
  });
}

async function bothStatus(server: RunningServer, host: string): Promise<string> {
  const shell = await sendRequest(server, { host, path: "/" });
  const api = await sendRequest(server, {
    host,
    path: "/api/agents",
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  return `${String(shell.status)}/${String(api.status)}`;
}

async function fetchHealth(server: RunningServer): Promise<{
  readonly status: number;
  readonly raw: string;
  readonly parsed: z.infer<typeof HealthResponseSchema>;
}> {
  const res = await sendRequest(server, { host: `127.0.0.1:${String(server.port)}`, path: "/health" });
  return { status: res.status, raw: res.body, parsed: parseJson(res.body, HealthResponseSchema) };
}

it("标准 1：PATH 无 tailscale 时经 ORCA_TAILSCALE_APP_BIN 命中假 App 命令并带 TAILSCALE_BE_CLI=1，Host 为 ts.net 名字回 200 且 /health 返回 ready", async () => {
  const harness = await startIsolatedServer({ installAppBin: true });
  await expect.poll(() => bothStatus(harness.server, TEST_DNS_NAME), { timeout: 6_000 }).toBe("200/200");
  const health = await fetchHealth(harness.server);
  expect(health.status).toBe(200);
  expect(health.parsed.tailscaleHost?.status).toBe("ready");
  expect(health.raw).not.toContain(TEST_DNS_NAME);
  expect(health.raw).not.toContain(harness.root);
  expect(health.raw).not.toContain("GUI failed");
  expect(harness.appCalls().length).toBeGreaterThanOrEqual(1);
});

it("标准 2：config.toml 显式配置 [tailscale].bin 指向要求 TAILSCALE_BE_CLI=1 的假 App 命令时，后台同样带该变量认出 ts.net 名字回 200 且不报 invalid_json", async () => {
  const explicitDir = mkdtempSync(join(tmpdir(), "orca-ts-explicit-660-"));
  cleanups.push(() => { rmSync(explicitDir, { recursive: true, force: true }); });
  const callsFile = join(explicitDir, "explicit-calls.jsonl");
  const explicitBin = join(explicitDir, "tailscale-app-cli");
  writeNodeWrapper(explicitBin, join(explicitDir, "tailscale-app-cli.mjs"), fakeTailscaleAppJs(callsFile, TEST_DNS_NAME));

  const harness = await startIsolatedServer({ installAppBin: false, configBin: explicitBin });
  await expect.poll(() => bothStatus(harness.server, TEST_DNS_NAME), { timeout: 6_000 }).toBe("200/200");
  const health = await fetchHealth(harness.server);
  expect(health.parsed.tailscaleHost?.status).toBe("ready");
  expect(hasInvalidJsonLog(harness.server.config.paths.logDir)).toBe(false);
  expect(readCalls(callsFile).length).toBeGreaterThanOrEqual(1);
});

it("标准 6：后台显式配置不存在的 [tailscale].bin 或 ORCA_TAILSCALE_BIN 时不回退到 ORCA_TAILSCALE_APP_BIN，且两处都找不到时 /health 报 unavailable 并在补装后自动认出", async () => {
  const missingRoot = mkdtempSync(join(tmpdir(), "orca-ts-missing-660-"));
  cleanups.push(() => { rmSync(missingRoot, { recursive: true, force: true }); });
  const missingBin = join(missingRoot, "does-not-exist-tailscale");

  const configMissing = await startIsolatedServer({ installAppBin: true, configBin: missingBin });
  await expect.poll(async () => (await fetchHealth(configMissing.server)).parsed.tailscaleHost, { timeout: 6_000 }).toMatchObject({
    status: "unavailable",
    reason: "not_installed",
  });
  expect(await bothStatus(configMissing.server, TEST_DNS_NAME)).toBe("403/403");
  expect(configMissing.appCalls()).toEqual([]);

  const envMissing = await startIsolatedServer({ installAppBin: true, envBin: missingBin });
  await expect.poll(async () => (await fetchHealth(envMissing.server)).parsed.tailscaleHost, { timeout: 6_000 }).toMatchObject({
    status: "unavailable",
    reason: "not_installed",
  });
  expect(await bothStatus(envMissing.server, TEST_DNS_NAME)).toBe("403/403");
  expect(envMissing.appCalls()).toEqual([]);

  const lateInstall = await startIsolatedServer({ installAppBin: false });
  await expect.poll(async () => (await fetchHealth(lateInstall.server)).parsed.tailscaleHost, { timeout: 6_000 }).toMatchObject({
    status: "unavailable",
    reason: "not_installed",
  });
  const unavailableHealth = await fetchHealth(lateInstall.server);
  expect(unavailableHealth.raw).not.toContain(lateInstall.root);
  expect(unavailableHealth.raw).not.toContain(hostname());

  lateInstall.installAppFake();
  await expect.poll(() => bothStatus(lateInstall.server, TEST_DNS_NAME), { timeout: 6_000 }).toBe("200/200");
  await expect.poll(async () => (await fetchHealth(lateInstall.server)).parsed.tailscaleHost?.status, { timeout: 6_000 }).toBe("ready");
});
