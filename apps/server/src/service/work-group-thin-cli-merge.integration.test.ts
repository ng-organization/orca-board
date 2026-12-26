import { execFile } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const GROUP = "wg-123-abc123";
/** 环境里默认的组故意跟 GROUP 不同：--group-id / --group 没被认出来就会打到别的组、拿到 404。 */
const OTHER_GROUP = "wg-456-def456";
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** 只会回 waiting 的后台替身；`bodies` 按顺序记下收到的合并请求体。 */
async function startWaitingStub(): Promise<{ readonly apiUrl: string; readonly bodies: readonly unknown[] }> {
  const bodies: unknown[] = [];
  const server: Server = createServer((req, res) => {
    text(req).then((body) => {
      bodies.push(parseJson(body, z.unknown()));
      const okPath = req.method === "POST" && req.url === `/api/work-groups/${GROUP}/merge`;
      res.writeHead(okPath ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify({
        groupId: GROUP,
        prNumber: 42,
        prUrl: "https://github.com/acme/widgets/pull/42",
        repoSlug: "acme/widgets",
        headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d",
        method: "merge_queue",
        status: "waiting",
        enqueued: true,
        inboxSeq: null,
        failedChecks: [],
        summary: "PR #42 waiting",
      }));
    }, (err: unknown) => { res.destroy(err instanceof Error ? err : new Error(String(err))); });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return { apiUrl: `http://127.0.0.1:${String(addr.port)}/api`, bodies };
}

function runThin(apiUrl: string, args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> {
  const dir = mkdtempSync(join(tmpdir(), "orca-thin-merge-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const script = join(dir, "orca");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: "tok", backendUrl: apiUrl }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: apiUrl, ORCA_WORK_GROUP_ID: OTHER_GROUP };
  return new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout });
    });
  });
}

it("thin-cli exits non-zero when waiting is returned without --no-wait, and exits 0 with --no-wait (sent as wait: false), passing --wait-minutes through", async () => {
  const { apiUrl, bodies } = await startWaitingStub();
  const interrupted = await runThin(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--wait-minutes", "7"]);
  expect(interrupted.code).not.toBe(0);
  expect(interrupted.stdout).toContain('"waiting"');

  const asyncMode = await runThin(apiUrl, ["work-group", "merge", "--group", GROUP, "--pr", "42", "--no-wait"]);
  expect(asyncMode.code).toBe(0);
  expect(asyncMode.stdout).toContain('"waiting"');
  expect(bodies).toEqual([{ pr: 42, waitMinutes: 7 }, { pr: 42, wait: false }]);
});

it("thin-cli forwards --move-forward, --jump, and --confirm-jump flags to the merge endpoint", async () => {
  const { apiUrl, bodies } = await startWaitingStub();
  const moved = await runThin(apiUrl, ["work-group", "merge", "--group", GROUP, "--pr", "42", "--no-wait", "--move-forward"]);
  expect(moved.code).toBe(0);
  const jumped = await runThin(apiUrl, ["work-group", "merge", "--group", GROUP, "--pr", "42", "--no-wait", "--jump", "--confirm-jump"]);
  expect(jumped.code).toBe(0);
  expect(bodies).toEqual([
    { pr: 42, wait: false, moveForward: true },
    { pr: 42, wait: false, jump: true, confirmJump: true },
  ]);
});

function runThinWithPreload(
  apiUrl: string,
  args: readonly string[],
  preloadSource: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "orca-thin-merge-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const script = join(dir, "orca");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  const preload = join(dir, "preload.cjs");
  const preloadTmp = `${preload}.${String(process.pid)}.tmp`;
  writeFileSync(preloadTmp, preloadSource, { mode: 0o600 });
  renameSync(preloadTmp, preload);
  const tokenFile = join(dir, "token.json");
  writeFileSync(tokenFile, JSON.stringify({ token: "tok", backendUrl: apiUrl }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: apiUrl, ORCA_WORK_GROUP_ID: OTHER_GROUP, ...extraEnv };
  return new Promise((done) => {
    execFile(process.execPath, ["--require", preload, script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
}

async function startCustomStub(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ readonly apiUrl: string }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return { apiUrl: `http://127.0.0.1:${String(addr.port)}/api` };
}

it("thin-cli sends only waiting merge via node:http rather than fetch, while wait and --no-wait still use fetch", async () => {
  const preload = [
    "globalThis.fetch = async () => {",
    '  const cause = Object.assign(new Error("Headers Timeout Error"), { name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT" });',
    '  throw new TypeError("fetch failed", { cause });',
    "};",
  ].join("\n");
  const { apiUrl } = await startCustomStub((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === `/api/work-groups/${GROUP}/wait`) {
        res.end(JSON.stringify({ groupId: GROUP, ended: false, reason: "timeout", terminal: null, unreadCount: 0 }));
        return;
      }
      res.end(JSON.stringify({
        groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", repoSlug: "acme/widgets",
        headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "merge_queue", status: "merged", enqueued: true,
        inboxSeq: 1, failedChecks: [], summary: "PR #42 merged",
      }));
    });
  });

  const merged = await runThinWithPreload(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--wait-minutes", "10"], preload);
  expect.soft({ code: merged.code, stderr: merged.stderr }).toEqual({ code: 0, stderr: "" });
  expect.soft(merged.stdout).toContain('"merged"');

  const waited = await runThinWithPreload(apiUrl, ["work-group", "wait", "--group-id", GROUP, "--timeout-seconds", "10"], preload);
  expect.soft(waited.code).not.toBe(0);
  expect.soft(waited.stderr).toMatch(/fetch failed/iu);

  const noWait = await runThinWithPreload(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--no-wait"], preload);
  expect.soft(noWait.code).not.toBe(0);
  expect.soft(noWait.stderr).toMatch(/fetch failed/iu);
});

it("thin-cli prints verification commands and criteria on mid-flight merge disconnect, not on ECONNREFUSED", async () => {
  const { apiUrl } = await startCustomStub((req) => {
    req.resume();
    req.on("end", () => {
      req.socket.destroy();
    });
  });
  const dropped = await runThinWithPreload(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42"], "");
  expect.soft(dropped.code).not.toBe(0);
  expect.soft(dropped.stderr).toContain(`orca work-group get --group-id ${GROUP}`);
  expect.soft(dropped.stderr).toContain("gh pr view 42 --json state,autoMergeRequest");
  expect.soft(dropped.stderr).toContain("-R <owner/repo>");
  expect.soft(dropped.stderr).toContain("gh api graphql");
  expect.soft(dropped.stderr).toContain("isInMergeQueue");
  expect.soft(dropped.stderr).toContain("orca:merge");
  expect.soft(dropped.stderr).not.toMatch(/PR page|already accepted/iu);
  expect.soft(dropped.stderr).toMatch(/MERGED.*autoMergeRequest.*merge queue.*OPEN/iu);

  const closedPort = await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => { reject(new Error("unexpected address")); });
        return;
      }
      const { port } = addr;
      srv.close(() => { resolve(port); });
    });
  });
  const down = await runThinWithPreload(`http://127.0.0.1:${String(closedPort)}/api`, ["work-group", "merge", "--group-id", GROUP, "--pr", "42"], "");
  expect.soft(down.code).not.toBe(0);
  expect.soft(down.stderr).not.toMatch(/already accepted/iu);
});

it("thin-cli exits on response body stall and on clean FIN truncation instead of hanging", async () => {
  const stalled = await startCustomStub((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"partial"');
      cleanups.push(() => { res.destroy(); });
    });
  });
  const shrinkBodyTimeoutPreload = [
    "const real = globalThis.setTimeout;",
    "globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30000 ? 80 : ms, ...rest);",
  ].join("\n");
  const stallRes = await runThinWithPreload(
    stalled.apiUrl,
    ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--wait-minutes", "1"],
    shrinkBodyTimeoutPreload,
  );
  expect.soft(stallRes.code).not.toBe(0);
  expect.soft(stallRes.stderr).toContain("cannot confirm whether");

  const truncated = await startCustomStub((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("abc");
      res.flushHeaders();
      res.socket?.end();
    });
  });
  const startedAt = Date.now();
  const truncRes = await runThinWithPreload(
    truncated.apiUrl,
    ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--wait-minutes", "1"],
    "",
  );
  expect.soft(truncRes.code).not.toBe(0);
  expect.soft(truncRes.stderr).toContain("cannot confirm whether");
  expect.soft(Date.now() - startedAt).toBeLessThan(1_500);
});


const MERGED_BODY = JSON.stringify({
  groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", repoSlug: "acme/widgets",
  headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "merge_queue", status: "merged", enqueued: true,
  inboxSeq: 1, failedChecks: [], summary: "PR #42 merged",
});

it("验收：thin-cli --wait-minutes 10，命令端的时限不短于后台最晚的回话时间（等待时长加最长轮询间隔）", async () => {
  // 后台只在轮询时判超时，间隔最多可配 600 秒；这里记下薄命令行挂了哪些一分钟以上的计时器。
  const preload = [
    "const real = globalThis.setTimeout;",
    "globalThis.setTimeout = (fn, ms, ...rest) => { if (ms >= 60000) process.stderr.write(`long-timer:${ms}\\n`); return real(fn, ms, ...rest); };",
  ].join("\n");
  const { apiUrl } = await startCustomStub((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(MERGED_BODY);
    });
  });
  const merged = await runThinWithPreload(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42", "--wait-minutes", "10"], preload);
  expect(merged.code, merged.stderr).toBe(0);
  const timers = [...merged.stderr.matchAll(/long-timer:(\d+)/gu)].map((match) => Number(match[1]));
  expect(timers.filter((ms) => ms < (10 * 60 + 600) * 1_000)).toEqual([]);
});

it("验收：thin-cli 中途断线的话说清不知道收没收下，断线前的旧合并记录不算已收下", async () => {
  const { apiUrl } = await startCustomStub((req) => {
    req.resume();
    req.on("end", () => { req.socket.destroy(); });
  });
  const dropped = await runThinWithPreload(apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42"], "");
  expect.soft(dropped.stderr).toMatch(/unknown|not known|cannot (tell|confirm|know)|whether/iu);
  expect.soft(dropped.stderr).toMatch(/\b(after|since|newer)\b/iu);
});

it("验收：thin-cli 设了 NODE_USE_ENV_PROXY 时，等合并的请求跟原来的 fetch 一样走代理", async () => {
  const proxied: string[] = [];
  const proxy = await startCustomStub((req, res) => {
    proxied.push(req.url ?? "");
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(MERGED_BODY);
    });
  });
  const direct = await startCustomStub((req, res) => { req.resume(); res.writeHead(500); res.end(); });
  const env = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: new URL(proxy.apiUrl).origin, NO_PROXY: "" };
  const merged = await runThinWithPreload(direct.apiUrl, ["work-group", "merge", "--group-id", GROUP, "--pr", "42"], "", env);
  expect.soft(proxied).toEqual([`${direct.apiUrl}/work-groups/${GROUP}/merge`]);
  expect.soft(merged.code, merged.stderr).toBe(0);
});

it("验收：thin-cli 连接还没建起来就超时，请求没发出去，不说中途断开", async () => {
  const preload = [
    'const net = require("node:net");',
    "net.Socket.prototype.connect = function () {",
    '  process.nextTick(() => { this.destroy(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" })); });',
    "  return this;",
    "};",
  ].join("\n");
  const down = await runThinWithPreload("http://127.0.0.1:9/api", ["work-group", "merge", "--group-id", GROUP, "--pr", "42"], preload);
  expect.soft(down.code).not.toBe(0);
  expect.soft(down.stderr).not.toMatch(/mid-flight|already accepted/iu);
});
