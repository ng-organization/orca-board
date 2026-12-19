import { request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { startServer, type RunningServer } from "./index.ts";

// #576 acceptance tests: the server resolves this machine's Tailscale name via `tailscale status --json`,
// refreshes it every [tailscale].refresh_seconds, and only accepts loopback plus that name as the Host.
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type FakeMode =
  | { readonly kind: "name"; readonly dnsName: string }
  | { readonly kind: "logged_out" }
  | { readonly kind: "hang" };

interface StartOptions {
  readonly installed: boolean;
  readonly binSource?: "env" | "config" | "env_overrides_config";
}

interface Env {
  readonly server: RunningServer;
  readonly setMode: (mode: FakeMode) => void;
  readonly installFake: () => void;
  readonly calls: () => readonly (readonly string[])[];
  readonly hasTailscaleFailureLog: () => boolean;
}

const CallArgsSchema = z.array(z.string());
const LogRecordSchema = z.looseObject({ event: z.string().optional() });

function fakeTailscaleScript(modeFile: string, callsFile: string): string {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const mode = JSON.parse(readFileSync(${JSON.stringify(modeFile)}, "utf8"));
if (mode.kind === "hang") {
  const started = Date.now();
  setInterval(() => { if (!existsSync(${JSON.stringify(modeFile)}) || Date.now() - started > 60000) process.exit(1); }, 200);
} else if (mode.kind === "logged_out") {
  process.stdout.write(JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "m1.tailnet.example." } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({
    BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [mode.dnsName.replace(/\\.$/, "")], Self: { DNSName: mode.dnsName },
  }) + "\\n");
}
`;
}

function fakeHcScript(): string {
  return `#!/usr/bin/env node
import { createInterface } from "node:readline";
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

function hasTailscaleFailureLogInDir(logDir: string): boolean {
  if (!existsSync(logDir)) return false;
  const files = readdirSync(logDir).filter((name) => name.endsWith(".jsonl"));
  for (const name of files) {
    const lines = readFileSync(join(logDir, name), "utf8").split("\n");
    for (const line of lines) {
      if (line.length === 0 || !/tailscale/iu.test(line)) continue;
      const record = parseJson(line, LogRecordSchema);
      const eventName = record.event ?? "";
      if (eventName === "http_rejected_host" || /(?:started|initialized)$/iu.test(eventName)) continue;
      return true;
    }
  }
  return false;
}

function buildTailscaleConfig(binSource: "env" | "config" | "env_overrides_config", tsBin: string, missingBin: string): {
  readonly toml: string;
  readonly envBin?: string;
} {
  if (binSource === "config") {
    return { toml: `[tailscale]\nbin = ${JSON.stringify(tsBin)}\nrefresh_seconds = 1\n` };
  }
  if (binSource === "env_overrides_config") {
    return {
      toml: `[tailscale]\nbin = ${JSON.stringify(missingBin)}\nrefresh_seconds = 1\n`,
      envBin: tsBin,
    };
  }
  return { toml: "[tailscale]\nrefresh_seconds = 1\n", envBin: tsBin };
}

/** `installed: false` points the configured tailscale binary at a path with nothing there yet (installFake() creates it later). */
async function startWithFakeTailscale(initial: FakeMode, options: StartOptions): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), "orca-ts-host-576-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const orcaHome = join(root, "orca-home");
  mkdirSync(join(orcaHome, "config"), { recursive: true });
  const distDir = join(root, "board-dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>shell 576</title>\n", "utf8");
  const modeFile = join(root, "fake-tailscale-mode.json");
  const callsFile = join(root, "fake-tailscale-calls.jsonl");
  const tsBin = join(root, "bin", "tailscale");
  mkdirSync(join(root, "bin"), { recursive: true });
  const setMode = (mode: FakeMode): void => {
    const tmp = `${modeFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(mode), "utf8");
    renameSync(tmp, modeFile);
  };
  const installFake = (): void => {
    writeFileSync(tsBin, fakeTailscaleScript(modeFile, callsFile), { encoding: "utf8", mode: 0o755 });
    chmodSync(tsBin, 0o755);
  };
  setMode(initial);
  if (options.installed) installFake();
  const tsCfg = buildTailscaleConfig(options.binSource ?? "env", tsBin, join(root, "bin", "missing-tailscale"));
  writeFileSync(join(orcaHome, "config", "config.toml"), tsCfg.toml, "utf8");
  const hcBin = join(root, "fake-hc");
  writeFileSync(hcBin, fakeHcScript(), { encoding: "utf8", mode: 0o755 });
  chmodSync(hcBin, 0o755);
  const env: Record<string, string | undefined> = {
    PATH: process.env["PATH"],
    ORCA_HOME: orcaHome,
    ORCA_PORT: "0",
    ORCA_HC_BIN: hcBin,
    ...(tsCfg.envBin !== undefined ? { ORCA_TAILSCALE_BIN: tsCfg.envBin } : {}),
    HC_SESSION: "isolated-tailscale-host-576",
    XDG_RUNTIME_DIR: join(root, "xdg-rt"),
    XDG_DATA_HOME: join(root, "xdg-data"),
  };
  const server = await startServer({ boardDistDir: distDir, configOptions: { env } });
  cleanups.push(() => server.stop());
  return {
    server,
    setMode,
    installFake,
    calls: () => readCalls(callsFile),
    hasTailscaleFailureLog: () => hasTailscaleFailureLogInDir(server.config.paths.logDir),
  };
}

interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

function send(
  server: RunningServer,
  opts: { readonly host: string; readonly path: string; readonly method?: string; readonly headers?: Readonly<Record<string, string>> },
): Promise<Reply> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path: opts.path,
        method: opts.method ?? "GET",
        setHost: false,
        headers: { host: opts.host, ...(opts.headers ?? {}) },
      },
      (res) => {
        res.resume();
        res.on("end", () => { resolvePromise({ status: res.statusCode ?? 0, headers: res.headers }); });
      },
    );
    req.once("error", rejectPromise);
    req.end();
  });
}

const shellStatus = async (server: RunningServer, host: string): Promise<number> =>
  (await send(server, { host, path: "/" })).status;

const apiStatus = async (server: RunningServer, host: string): Promise<number> =>
  (
    await send(server, {
      host,
      path: "/api/agents",
      headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
    })
  ).status;

const bothStatus = async (server: RunningServer, host: string): Promise<string> =>
  `${String(await shellStatus(server, host))}/${String(await apiStatus(server, host))}`;

const NAME_M1: FakeMode = { kind: "name", dnsName: "m1.tailnet.example." };

it("标准1：ORCA_TAILSCALE_BIN 指到假 tailscale 且报 m1.tailnet.example. 时，Host 为该名字（不带端口、带 :443、大小写不同带 :8443）界面外壳与带凭证接口都回 200", async () => {
  const { server } = await startWithFakeTailscale(NAME_M1, { installed: true, binSource: "env" });
  for (const host of ["m1.tailnet.example", "m1.tailnet.example:443", "M1.Tailnet.Example:8443"]) {
    await expect.poll(() => bothStatus(server, host), { message: `Host ${host}`, timeout: 4_000 }).toBe("200/200");
  }
});

it("标准1：配置 [tailscale].bin 生效，且环境变量 ORCA_TAILSCALE_BIN 能覆盖 [tailscale].bin", async () => {
  const fromConfig = await startWithFakeTailscale(NAME_M1, { installed: true, binSource: "config" });
  await expect.poll(() => bothStatus(fromConfig.server, "m1.tailnet.example"), { message: "[tailscale].bin 生效", timeout: 4_000 }).toBe("200/200");

  const envWins = await startWithFakeTailscale(NAME_M1, { installed: true, binSource: "env_overrides_config" });
  await expect.poll(() => bothStatus(envWins.server, "m1.tailnet.example"), { message: "ORCA_TAILSCALE_BIN 覆盖 [tailscale].bin", timeout: 4_000 }).toBe("200/200");
});

it("标准2：Host 为 m2.tailnet.example、evil.example、192.0.2.1 回 403；127.0.0.1:<端口> 与 localhost:<端口> 照旧能用", async () => {
  const { server } = await startWithFakeTailscale(NAME_M1, { installed: true });
  await expect.poll(() => shellStatus(server, "m1.tailnet.example"), { message: "先认上本机名字", timeout: 4_000 }).toBe(200);
  for (const host of ["m2.tailnet.example", "evil.example", "192.0.2.1"]) {
    expect(await bothStatus(server, host), `Host ${host}`).toBe("403/403");
  }
  for (const host of [`127.0.0.1:${String(server.port)}`, `localhost:${String(server.port)}`]) {
    expect(await bothStatus(server, host), `Host ${host}`).toBe("200/200");
  }
});

const START_FAILURES: ReadonlyArray<{ readonly what: string; readonly mode: FakeMode; readonly installed: boolean }> = [
  { what: "假 tailscale 不存在", mode: NAME_M1, installed: false },
  { what: "假 tailscale 报没登录", mode: { kind: "logged_out" }, installed: true },
  { what: "假 tailscale 卡住超时", mode: { kind: "hang" }, installed: true },
];

for (const failure of START_FAILURES) {
  it(`标准3：起后台时${failure.what}——照常起来、只认回环、日志有一条记录；改成报名字后一个 refresh_seconds 加几秒内认上，名字再变旧名 403 新名通`, async () => {
    const env = await startWithFakeTailscale(failure.mode, { installed: failure.installed });
    const { server } = env;
    expect(await bothStatus(server, `127.0.0.1:${String(server.port)}`)).toBe("200/200");
    await expect.poll(() => env.hasTailscaleFailureLog(), { message: "日志里有一条 tailscale 记录", timeout: 12_000 }).toBe(true);
    expect(await bothStatus(server, "m1.tailnet.example")).toBe("403/403");
    env.setMode(NAME_M1);
    if (!failure.installed) env.installFake();
    await expect.poll(() => bothStatus(server, "m1.tailnet.example"), { message: "认上 m1", timeout: 6_000 }).toBe("200/200");
    env.setMode({ kind: "name", dnsName: "m3.tailnet.example." });
    await expect.poll(() => bothStatus(server, "m3.tailnet.example"), { message: "认上 m3", timeout: 6_000 }).toBe("200/200");
    expect(await bothStatus(server, "m1.tailnet.example"), "旧名字不再认").toBe("403/403");
  });
}

it("标准4：带 Origin 的请求和 OPTIONS 预检都不回任何 Access-Control-* 头", async () => {
  const { server } = await startWithFakeTailscale(NAME_M1, { installed: true });
  await expect.poll(() => shellStatus(server, "m1.tailnet.example"), { message: "先认上本机名字", timeout: 4_000 }).toBe(200);
  const auth = { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  const replies = [
    await send(server, { host: "m1.tailnet.example", path: "/api/agents", headers: { ...auth, origin: "https://evil.example" } }),
    await send(server, { host: "m1.tailnet.example", path: "/", headers: { origin: "https://m1.tailnet.example" } }),
    await send(server, {
      host: "m1.tailnet.example",
      path: "/api/agents",
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "GET", "access-control-request-headers": "authorization" },
    }),
    await send(server, {
      host: `127.0.0.1:${String(server.port)}`,
      path: "/api/agents",
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    }),
  ];
  for (const reply of replies) {
    expect(Object.keys(reply.headers).filter((h) => h.toLowerCase().startsWith("access-control-"))).toEqual([]);
  }
});

it("标准5：后台调假 tailscale 时只用到只读查询 status --json 或 serve status --json，且定期刷新至少查过 2 次 status --json（假脚本记下每次的参数）", async () => {
  const isStatusCall = (argv: readonly string[]): boolean =>
    argv.length === 2 && argv[0] === "status" && argv[1] === "--json";
  const isServeStatusCall = (argv: readonly string[]): boolean =>
    argv.length === 3 && argv[0] === "serve" && argv[1] === "status" && argv[2] === "--json";
  const env = await startWithFakeTailscale(NAME_M1, { installed: true });
  await expect.poll(() => env.calls().filter(isStatusCall).length, { message: "至少触发过 2 次 status --json", timeout: 4_000 }).toBeGreaterThanOrEqual(2);
  const calls = env.calls();
  expect(calls.filter(isStatusCall).length).toBeGreaterThanOrEqual(2);
  for (const argv of calls) {
    expect(isStatusCall(argv) || isServeStatusCall(argv), JSON.stringify(argv)).toBe(true);
  }
});
