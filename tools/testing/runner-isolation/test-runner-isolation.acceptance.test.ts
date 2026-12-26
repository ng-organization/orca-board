import { existsSync, realpathSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { connect, createServer } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createVitest } from "vitest/node";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const OWNER_PORT = 47821;
const MARKER = "ORCA_ISOLATED_RUN";
const DIR_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
const OUTSIDE_KEYS = ["ORCA_HOME", "ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR", "ORCA_PORT", "ORCA_URL"] as const;
const SHARED_ROOTS = new Set(["/", "/tmp", "/var/tmp", "/private/tmp"]);
const PORT_ZERO_HINT = /(?:\bport\b|ORCA_PORT|端口)[\s=:"'`]*0\b|listen\(\s*0\s*\)/iu;


interface SeenDir {
  readonly value: string;
  readonly real: string;
}

interface SeenEnv {
  readonly dirs: Readonly<Record<string, SeenDir | null>>;
  readonly outside: Readonly<Record<string, string | null>>;
  readonly marker: string | null;
}

function realOf(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

function commonRoot(paths: readonly string[]): string {
  const split = paths.map((p) => p.split(sep));
  const first = split[0] ?? [];
  let n = 0;
  while (n < first.length && split.every((parts) => parts[n] === first[n])) n += 1;
  const joined = first.slice(0, n).join(sep);
  return joined === "" ? sep : joined;
}

function seenInThisProcess(): SeenEnv {
  return {
    dirs: Object.fromEntries(DIR_KEYS.map((key) => {
      const value = process.env[key];
      return [key, value === undefined || value === "" ? null : { value, real: realOf(value) }];
    })),
    outside: Object.fromEntries(OUTSIDE_KEYS.map((key) => [key, process.env[key] ?? null])),
    marker: process.env[MARKER] ?? null,
  };
}

function isolationProblems(seen: SeenEnv): string[] {
  const problems: string[] = [];
  const accountHome = realOf(userInfo().homedir);
  const reals: string[] = [];
  for (const key of DIR_KEYS) {
    const dir = seen.dirs[key] ?? null;
    if (dir === null || !isAbsolute(dir.value)) {
      problems.push(`${key} 没指到绝对路径：${String(dir?.value)}`);
      continue;
    }
    if (isSameOrInside(dir.real, accountHome)) problems.push(`${key}=${dir.value} 在系统账号家目录下`);
    reals.push(dir.real);
  }
  if (reals.length === DIR_KEYS.length) {
    const root = commonRoot(reals);
    if (SHARED_ROOTS.has(root) || isSameOrInside(accountHome, root)) {
      problems.push(`HOME 和四个 XDG 目录不在同一个本文件自己的目录下（共同上级只到 ${root}）`);
    }
  }
  for (const key of OUTSIDE_KEYS) {
    const value = seen.outside[key] ?? null;
    if (value !== null && value !== "") problems.push(`${key} 没清掉：${value}`);
  }
  if (seen.marker === null || seen.marker.trim() === "") problems.push(`${MARKER} 没设`);
  return problems;
}

it("#216 1 unit 项目：HOME 和四个 XDG 目录在本文件自己的临时目录、不在系统账号家目录下，ORCA_* 已清掉，标记已设", () => {
  expect(isolationProblems(seenInThisProcess())).toEqual([]);
});


type Outcome = { readonly kind: "went-through" } | { readonly kind: "refused"; readonly text: string };
type Attempt = "listen" | "net.connect" | "http.request" | "fetch";

function errorText(err: unknown, depth = 0): string {
  if (depth > 4) return "";
  if (!(err instanceof Error)) return String(err);
  const parts = [err.message, "code" in err ? String(err.code) : ""];
  if (err instanceof AggregateError) parts.push(...err.errors.map((inner: unknown) => errorText(inner, depth + 1)));
  if (err.cause !== undefined) parts.push(errorText(err.cause, depth + 1));
  return parts.filter((part) => part !== "").join(" | ");
}

function refused(err: unknown): Outcome {
  return { kind: "refused", text: errorText(err) };
}

function listenOutcome(port: number, host: string): Promise<Outcome> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", (err) => { done(refused(err)); });
    server.once("listening", () => { server.close(); done({ kind: "went-through" }); });
    try {
      server.listen(port, host);
    } catch (err: unknown) {
      done(refused(err));
    }
  });
}

function connectOutcome(port: number, host: string): Promise<Outcome> {
  return new Promise((done) => {
    try {
      const socket = connect({ port, host });
      socket.once("connect", () => { socket.destroy(); done({ kind: "went-through" }); });
      socket.once("error", (err) => { done(refused(err)); });
    } catch (err: unknown) {
      done(refused(err));
    }
  });
}

function httpOutcome(port: number, host: string): Promise<Outcome> {
  return new Promise((done) => {
    try {
      const req = httpRequest({ port, host, path: "/", agent: false });
      req.once("response", (res) => { res.resume(); done({ kind: "went-through" }); });
      req.once("error", (err) => { done(refused(err)); });
      req.end();
    } catch (err: unknown) {
      done(refused(err));
    }
  });
}

async function fetchOutcome(port: number, host: string): Promise<Outcome> {
  const urlHost = host.includes(":") ? `[${host}]` : host;
  try {
    const res = await fetch(`http://${urlHost}:${String(port)}/`);
    await res.body?.cancel();
    return { kind: "went-through" };
  } catch (err: unknown) {
    return refused(err);
  }
}

const ATTEMPTS: Readonly<Record<Attempt, (port: number, host: string) => Promise<Outcome>>> = {
  listen: listenOutcome,
  "net.connect": connectOutcome,
  "http.request": httpOutcome,
  fetch: fetchOutcome,
};

async function requirePortBlock(): Promise<void> {
  const probe = await listenOutcome(OWNER_PORT, "127.0.0.1");
  if (probe.kind !== "refused" || !PORT_ZERO_HINT.test(probe.text) || probe.text.includes("EADDRINUSE")) {
    throw new Error(`本进程拦 47821 还没生效（listen 127.0.0.1:47821 的结果：${JSON.stringify(probe)}），不往下碰 47821`);
  }
}

function startLocalHttpServer(): Promise<{ readonly server: HttpServer; readonly port: number }> {
  return new Promise((done, fail) => {
    const server = createHttpServer((req, res) => { req.resume(); res.end("ok"); });
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      done({ server, port: typeof addr === "object" && addr !== null ? addr.port : 0 });
    });
  });
}

function stopHttpServer(server: HttpServer): Promise<void> {
  server.closeAllConnections();
  return new Promise((done) => { server.close(() => { done(); }); });
}

const BLOCKED_CASES = (["listen", "net.connect", "http.request", "fetch"] as const).flatMap((attempt) =>
  (["127.0.0.1", "::1", "localhost"] as const).map((host) => ({ attempt, host })));

describe("#216 4 本进程拦 47821：抛错、写明改用端口 0", () => {
  it.each(BLOCKED_CASES)("#216 4 $attempt $host:47821 被拦", async ({ attempt, host }) => {
    await requirePortBlock();
    const outcome = await ATTEMPTS[attempt](OWNER_PORT, host);
    expect(outcome.kind === "refused" ? outcome.text : "went through (not refused)").toMatch(PORT_ZERO_HINT);
  });

  it("#216 4 别的端口不受影响：listen 0、net.connect、http.request、fetch 照常", async () => {
    await requirePortBlock();
    const { server, port } = await startLocalHttpServer();
    try {
      const outcomes = {
        listenZeroIpv4: await listenOutcome(0, "127.0.0.1"),
        listenZeroLocalhost: await listenOutcome(0, "localhost"),
        connect: await connectOutcome(port, "127.0.0.1"),
        http: await httpOutcome(port, "127.0.0.1"),
        fetch: await fetchOutcome(port, "127.0.0.1"),
      };
      const through = { kind: "went-through" };
      expect(outcomes).toEqual({ listenZeroIpv4: through, listenZeroLocalhost: through, connect: through, http: through, fetch: through });
    } finally {
      await stopHttpServer(server);
    }
  });
});


it("#216 6 vitest 配置：正好 unit、integration、e2e 三个 project，根上有 globalSetup，三个 project 都挂着同一套 setupFiles（都在 tools/testing/ 下）", async () => {
  const vitest = await createVitest({ config: join(REPO, "vitest.config.ts"), root: REPO, watch: false, run: true }, {}, {});
  try {
    const testingDir = `${join(REPO, "tools", "testing")}${sep}`;
    const runnerFiles = (files: readonly string[]): string[] => files.filter((file) => file.startsWith(testingDir)).sort();
    const rootGlobalSetup = runnerFiles([vitest.config.globalSetup].flat());
    const projects = vitest.projects
      .map((project) => ({ name: project.name, setupFiles: runnerFiles(project.config.setupFiles) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const unitSetup = projects.find((project) => project.name === "unit")?.setupFiles ?? [];
    expect({ hasRootGlobalSetup: rootGlobalSetup.length > 0, hasSetupFiles: unitSetup.length > 0, projects }).toEqual({
      hasRootGlobalSetup: true,
      hasSetupFiles: true,
      projects: ["e2e", "integration", "unit"].map((name) => ({ name, setupFiles: unitSetup })),
    });
  } finally {
    await vitest.close();
  }
});
