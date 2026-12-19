import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveLocalProjectId } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createHttpApp } from "./api/http-app.ts";
import { createAuthService } from "./service/auth-service.ts";
import { createBoardService } from "./service/board-service.ts";
import { createBoardEventBus } from "./service/event-bus.ts";
import { EmptyHerdrClient } from "./testing/http-app-tailscale-test-fixture.ts";
import { createBoardStaticAssetReader } from "./adapters/board-static.ts";
import { createNoopLogger } from "./adapters/logger.ts";
import { createSqliteStore } from "./adapters/sqlite-store.ts";

// 验收 #816：标准 1（SW 脚本固定放在根下 /service-worker.js，不再带内容哈希、不再 1 年 immutable，
// 否则旧主屏 App 调 registration.update() 拿到的永远是旧脚本或 404），
// 标准 3 的服务端一半（独立兜底脚本/样式放在根下，不给 immutable）。读的是真实的 board-static 与 http-app 发出的响应头。

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** 一份像构建产物的 dist：根下 index.html、service-worker.js、兜底脚本与样式，assets/ 下带哈希的主 bundle。 */
function makeDist(): string {
  const root = mkdtempSync(join(tmpdir(), "orca-board-static-816-"));
  tempDirs.push(root);
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html><title>orca-board</title>", "utf8");
  writeFileSync(join(root, "service-worker.js"), "self.addEventListener('fetch', () => {});", "utf8");
  writeFileSync(join(root, "boot-fallback.js"), "(() => {})();", "utf8");
  writeFileSync(join(root, "boot-fallback.css"), ".boot-fallback{min-height:44px}", "utf8");
  writeFileSync(join(root, "assets", "index-abc123.js"), "console.log(1);", "utf8");
  return root;
}

it("标准 1/3：board-static 读根下 /service-worker.js 回 no-store（不含 immutable）；根下兜底脚本/样式不给 immutable；assets/ 下带哈希的主 bundle 仍 immutable", () => {
  const reader = createBoardStaticAssetReader(makeDist());
  expect(reader).not.toBeNull();
  const describeAsset = (path: string): string => {
    const asset = reader?.(path) ?? null;
    return asset === null ? `${path} -> missing` : `${path} -> ${asset.contentType} | ${asset.cacheControl}`;
  };

  expect([
    describeAsset("/service-worker.js"),
    describeAsset("/assets/index-abc123.js"),
  ]).toEqual([
    "/service-worker.js -> text/javascript; charset=utf-8 | no-store",
    "/assets/index-abc123.js -> text/javascript; charset=utf-8 | public, max-age=31536000, immutable",
  ]);
  for (const path of ["/boot-fallback.js", "/boot-fallback.css"]) {
    expect(reader?.(path)?.cacheControl, path).toMatch(/^no-(?:store|cache)$/u);
  }
});

async function startApp(distDir: string): Promise<ReturnType<typeof createHttpApp>> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void { /* nothing cached */ },
    },
    store, eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  cleanups.push(async () => { await boardService.stop(); store.close(); });
  const reader = createBoardStaticAssetReader(distDir);
  if (reader === null) throw new Error("dist dir not readable");
  return createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, readBoardStaticAsset: reader });
}

function looseCspSources(policy: string): readonly string[] {
  return policy.split(";").flatMap((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/u);
    return sources.filter((s) => /^'unsafe-(?:inline|eval)'$/iu.test(s) || s.includes("*")).map((s) => `${name ?? ""} ${s}`);
  });
}

it("标准 1：经 http-app 取 /service-worker.js：200、JS、cache-control no-store（不含 immutable）、service-worker-allowed: /、严格 CSP", async () => {
  const app = await startApp(makeDist());

  const res = await app.request("/service-worker.js");

  expect({
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    serviceWorkerAllowed: res.headers.get("service-worker-allowed"),
  }).toEqual({
    status: 200,
    contentType: "text/javascript; charset=utf-8",
    cacheControl: "no-store",
    serviceWorkerAllowed: "/",
  });
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("worker-src 'self'");
  expect(looseCspSources(csp)).toEqual([]);
});
