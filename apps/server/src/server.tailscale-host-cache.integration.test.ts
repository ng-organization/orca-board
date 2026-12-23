import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoopLogger } from "./adapters/logger.ts";
import { createTailscaleHostResolver } from "./adapters/tailscale/tailscale-host-resolver.ts";
import { EmptyHerdrClient } from "./testing/http-app-tailscale-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #818 acceptance AC4 (+ AC5 ENOENT): the backend caches the recognised Tailscale name in
// <stateDir>/tailscale-host-cache.json (0600), trusts it right after a restart while the first probe is still
// running, and drops it as soon as that first probe definitively says Tailscale is down or missing.
// Everything runs in a throwaway ORCA_HOME on a random port, with a fake `tailscale` script; nothing real is touched.

const HOST = "m1.tailnet.example";
const CACHE_FILE_NAME = "tailscale-host-cache.json";

type FakeMode = "name" | "logged_out" | "hold";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** status --json answers per the mode file; "hold" keeps the first probe pending until the mode changes. */
function fakeTailscaleScript(modeFile: string): string {
  return `#!/usr/bin/env node
import { readFileSync } from "node:fs";
if (process.argv[2] === "serve") { process.stdout.write("{}\\n"); process.exit(0); }
const readMode = () => JSON.parse(readFileSync(${JSON.stringify(modeFile)}, "utf8"));
const answer = (mode) => {
  const body = mode === "logged_out"
    ? { BackendState: "NeedsLogin" }
    : { BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true },
        CertDomains: [${JSON.stringify(HOST)}], Self: { DNSName: ${JSON.stringify(`${HOST}.`)} } };
  process.stdout.write(JSON.stringify(body) + "\\n");
};
const startedAt = Date.now();
const poll = () => {
  const mode = readMode();
  if (mode !== "hold") return answer(mode);
  if (Date.now() - startedAt > 15000) process.exit(1);
  setTimeout(poll, 25);
};
poll();
`;
}

interface Harness {
  readonly cacheFile: string;
  setMode(mode: FakeMode): void;
  /** Starts the backend on the same isolated ORCA_HOME; `missingTailscale` points ORCA_TAILSCALE_BIN at nothing. */
  start(options?: { readonly missingTailscale?: boolean }): Promise<RunningServer>;
}

function createHarness(initial: FakeMode): Harness {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-cache-818-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const orcaHome = join(root, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true });
  writeFileSync(join(orcaHome, "config", "config.toml"), "[tailscale]\nrefresh_seconds = 30\n", "utf8");
  const distDir = join(root, "board-dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>shell 818</title>\n", "utf8");
  const modeFile = join(root, "fake-tailscale-mode.json");
  const tsBin = join(root, "bin", "tailscale");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(tsBin, fakeTailscaleScript(modeFile), { encoding: "utf8", mode: 0o755 });
  const setMode = (mode: FakeMode): void => {
    const tmp = `${modeFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(mode), "utf8");
    renameSync(tmp, modeFile);
  };
  setMode(initial);
  return {
    cacheFile: join(orcaHome, "state", CACHE_FILE_NAME),
    setMode,
    async start(options) {
      const env: Record<string, string | undefined> = {
        PATH: process.env["PATH"], HOME: join(root, "home"), ORCA_HOME: orcaHome, ORCA_PORT: "0",
        ORCA_TAILSCALE_BIN: options?.missingTailscale === true ? join(root, "bin", "missing-tailscale") : tsBin,
        HC_SESSION: "isolated-tailscale-cache-818", XDG_RUNTIME_DIR: join(root, "xdg-rt"), XDG_DATA_HOME: join(root, "xdg-data"),
      };
      const server = await startServer({ boardDistDir: distDir, configOptions: { env }, herdrClient: new EmptyHerdrClient() });
      cleanups.push(() => server.stop());
      return server;
    },
  };
}

function send(server: RunningServer, host: string, path: string): Promise<{ readonly status: number; readonly body: string }> {
  const headers = path.startsWith("/api/")
    ? { host, authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION }
    : { host };
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({ host: "127.0.0.1", port: server.port, path, method: "GET", setHost: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.on("end", () => { resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }); });
    });
    req.once("error", rejectPromise);
    req.end();
  });
}

const shellAndApi = async (server: RunningServer, host: string): Promise<string> =>
  `${String((await send(server, host, "/")).status)}/${String((await send(server, host, "/api/agents")).status)}`;

/**
 * Every log line except the pre-existing `http_rejected_host` records: once the name is forgotten, rejecting it is
 * the old Host-guard behaviour (#818 does not change it), and only a `*.ts.net` name is always redacted there.
 */
function readLogsOtherThanHostRejections(logDir: string): string {
  if (!existsSync(logDir)) return "";
  return readdirSync(logDir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(logDir, name), "utf8").split("\n"))
    .filter((line) => !line.includes("http_rejected_host"))
    .join("\n");
}

it("AC4：认出域名后写入 <stateDir>/tailscale-host-cache.json，权限 0600；/health 与诊断日志不含真实域名", async () => {
  const harness = createHarness("name");
  const server = await harness.start();
  expect(harness.cacheFile).toBe(join(server.config.paths.stateDir, CACHE_FILE_NAME));
  await expect.poll(() => shellAndApi(server, HOST), { message: "先认上域名", timeout: 2_000 }).toBe("200/200");
  await expect.poll(() => existsSync(harness.cacheFile), { message: "缓存文件已写入", timeout: 2_000 }).toBe(true);
  expect((statSync(harness.cacheFile).mode & 0o777).toString(8)).toBe("600");

  const health = await send(server, `127.0.0.1:${String(server.port)}`, "/health");
  expect(health.status).toBe(200);
  expect(health.body.toLowerCase()).not.toContain("tailnet.example");
  await server.stop();
  expect(readLogsOtherThanHostRejections(server.config.paths.logDir).toLowerCase()).not.toContain("tailnet.example");
});

describe("AC4：已有缓存时重启后台", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = createHarness("name");
    const first = await harness.start();
    await vi.waitFor(() => { expect(existsSync(harness.cacheFile), "首轮运行写下缓存文件").toBe(true); }, { timeout: 3_000, interval: 50 });
    await first.stop();
  });

  it("首次探活尚未返回时已缓存域名立即通过 Host 校验（200）；首次探活报 not_running（NeedsLogin）后立即 403 并删除缓存文件", async () => {
    harness.setMode("hold");
    const server = await harness.start();
    expect(await shellAndApi(server, HOST), "首次探活还卡着，凭缓存放行").toBe("200/200");
    const health = await send(server, `127.0.0.1:${String(server.port)}`, "/health");
    expect(health.body.toLowerCase()).not.toContain("tailnet.example");

    harness.setMode("logged_out");
    await expect.poll(() => shellAndApi(server, HOST), { message: "首次探活报下线后撤销", timeout: 2_000 }).toBe("403/403");
    expect(existsSync(harness.cacheFile), "缓存文件已删除").toBe(false);
    await server.stop();
    expect(readLogsOtherThanHostRejections(server.config.paths.logDir).toLowerCase()).not.toContain("tailnet.example");
  });

  it("首次探活报 not_installed（tailscale 不存在）后立即 403 并删除缓存文件", async () => {
    const server = await harness.start({ missingTailscale: true });
    await expect.poll(() => shellAndApi(server, HOST), { message: "首次探活报未安装后撤销", timeout: 2_000 }).toBe("403/403");
    expect(existsSync(harness.cacheFile), "缓存文件已删除").toBe(false);
  });
});

it("AC5：tailscale 不存在（真实 ENOENT）时首次探活毫秒级落定为 not_installed，start() 不空等 2 秒", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-enoent-818-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const resolver = createTailscaleHostResolver({ platform: "linux", bin: join(root, "missing", "tailscale"), refreshSeconds: 30, logger: createNoopLogger() });
  cleanups.push(() => resolver.stop());
  const startedAt = performance.now();
  await resolver.start();
  expect(performance.now() - startedAt).toBeLessThan(1_000);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_installed" });
});
