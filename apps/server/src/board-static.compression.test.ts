import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { deriveBoardBuildId, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createBoardStaticAssetReader } from "./adapters/board-static.ts";
import { createNoopLogger } from "./adapters/logger.ts";
import type { ProjectResolverPort } from "./adapters/project-resolver.ts";
import { createSqliteStore } from "./adapters/sqlite-store.ts";
import { createHttpApp } from "./api/http-app.ts";
import { createAuthService } from "./service/auth-service.ts";
import { createBoardService } from "./service/board-service.ts";
import { createBoardEventBus } from "./service/event-bus.ts";
import { EmptyHerdrClient } from "./testing/http-app-tailscale-test-fixture.ts";

// 验收 #953：看板静态资源按 Accept-Encoding 压缩（br 优先、其次 gzip），可压缩资源都带 Vary: Accept-Encoding。
// 全部走真实的 createBoardStaticAssetReader(distDir) 接进 createHttpApp，用 app.request 发请求，
// 只看响应头和响应体（解压后与磁盘原文逐字节比），不碰内部实现。

type App = ReturnType<typeof createHttpApp>;

const MAIN_JS = "assets/index-C0mp953.js";
const MAIN_CSS = "assets/index-C0mp953.css";
const WOFF2 = "assets/inter-latin-953.woff2";
const TTF = "assets/mono-953.ttf";
const HTML_TYPE = "text/html; charset=utf-8";
const JS_TYPE = "text/javascript; charset=utf-8";
const CSS_TYPE = "text/css; charset=utf-8";
const IMMUTABLE = "public, max-age=31536000, immutable";

/** 请求路径 → 磁盘上对应的文件（SPA 路由回首页）。 */
const ROUTES: Readonly<Record<string, string>> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/projects/alpha": "index.html",
  [`/${MAIN_JS}`]: MAIN_JS,
  "/service-worker.js": "service-worker.js",
  "/boot-fallback.js": "boot-fallback.js",
  [`/${MAIN_CSS}`]: MAIN_CSS,
  "/boot-fallback.css": "boot-fallback.css",
  [`/${WOFF2}`]: WOFF2,
  [`/${TTF}`]: TTF,
};
const COMPRESSIBLE_PATHS = Object.keys(ROUTES);
/** 标准 1 点名的四类：首页 HTML、脚本、样式、字体。 */
const NEGOTIATED_PATHS = ["/", `/${MAIN_JS}`, "/service-worker.js", `/${MAIN_CSS}`, `/${WOFF2}`, `/${TTF}`];

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function lines(count: number, line: (i: number) => string): string {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) out.push(line(i));
  return out.join("\n");
}

/** 带文件头魔数、内容有规律（可压缩）的二进制样本，模拟字体与位图。 */
function binarySample(magic: readonly number[], size: number): Buffer {
  const bytes = Buffer.alloc(size);
  Buffer.from(magic).copy(bytes);
  for (let i = magic.length; i < size; i += 1) bytes[i] = (i * 7) % 61;
  return bytes;
}

/** 一份像构建产物的 dist；文本都够大且可压缩，主脚本 100 KiB 以上。 */
function makeDist(): string {
  const root = mkdtempSync(join(tmpdir(), "orca-board-static-953-"));
  tempDirs.push(root);
  const files: Readonly<Record<string, string | Buffer>> = {
    "index.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>orca-board rev-1</title><link rel="stylesheet" href="/${MAIN_CSS}"><link rel="stylesheet" href="/boot-fallback.css"><script type="module" crossorigin src="/${MAIN_JS}"></script></head><body><div id="root"></div>\n${lines(200, (i) => `<noscript data-row="${String(i)}"><p class="boot-hint">Orca board needs JavaScript to show agent ${String(i)}.</p></noscript>`)}\n</body></html>\n`,
    [MAIN_JS]: `/* rev-1 */\n${lines(1200, (i) => `export function handleAgentEvent${String(i)}(input) { const value = input.count * ${String(i)}; if (value > ${String(i % 97)}) { return "agent-${String(i)}-" + String(value); } return null; }`)}\n`,
    "service-worker.js": `/* rev-1 */\n${lines(120, (i) => `self.addEventListener("message", (event) => { if (event.data === "ping-${String(i)}") event.source?.postMessage("pong-${String(i)}"); });`)}\n`,
    "boot-fallback.js": `/* rev-1 */\n${lines(120, (i) => `(() => { const el = document.getElementById("boot-${String(i)}"); if (el !== null) el.hidden = false; })();`)}\n`,
    [MAIN_CSS]: `/* rev-1 */\n${lines(400, (i) => `.agent-card-${String(i)} { display: flex; gap: 8px; padding: 12px 16px; border-radius: 12px; color: var(--fg-${String(i % 9)}); }`)}\n`,
    "boot-fallback.css": `/* rev-1 */\n${lines(120, (i) => `.boot-fallback-${String(i)} { min-height: 44px; margin: 0 auto; font: 16px/1.4 system-ui, sans-serif; }`)}\n`,
    [WOFF2]: binarySample([0x77, 0x4f, 0x46, 0x32], 24_576),
    [TTF]: binarySample([0x00, 0x01, 0x00, 0x00], 24_576),
    "icon-192.png": binarySample([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 16_384),
    "favicon.ico": binarySample([0x00, 0x00, 0x01, 0x00, 0x01, 0x00], 16_384),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function disk(root: string, path: string): Buffer {
  return readFileSync(join(root, ROUTES[path] ?? path.slice(1)));
}

async function startApp(distDir: string): Promise<App> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 });
  const projectResolver: ProjectResolverPort = {
    resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache(): void { /* nothing cached */ },
  };
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(), projectResolver, store, eventBus, logger,
    activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  cleanups.push(async () => { await boardService.stop(); store.close(); });
  const readBoardStaticAsset = createBoardStaticAssetReader(distDir);
  if (readBoardStaticAsset === null) throw new Error("dist dir not readable");
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  return createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, readBoardStaticAsset });
}

async function get(app: App, path: string, acceptEncoding: string | undefined): Promise<Response> {
  return app.request(path, acceptEncoding === undefined ? {} : { headers: { "accept-encoding": acceptEncoding } });
}

const DECODERS: Readonly<Partial<Record<string, (raw: Buffer) => Buffer>>> = { br: brotliDecompressSync, gzip: gunzipSync };

interface Received {
  readonly encoding: string | null;
  readonly raw: Buffer;
  readonly decoded: Buffer;
}

async function receive(res: Response): Promise<Received> {
  const raw = Buffer.from(await res.arrayBuffer());
  const encoding = res.headers.get("content-encoding");
  const decode = encoding === null ? undefined : DECODERS[encoding];
  return { encoding, raw, decoded: decode === undefined ? raw : decode(raw) };
}

function varyIncludesAcceptEncoding(res: Response): boolean {
  return (res.headers.get("vary") ?? "").split(",").some((token) => token.trim().toLowerCase() === "accept-encoding");
}

/** label 只用于测试名；header 为 undefined 表示请求不带 Accept-Encoding。 */
const NEGOTIATION_CASES: ReadonlyArray<{ readonly label: string; readonly header: string | undefined; readonly expected: string | null }> = [
  { label: "gzip, br", header: "gzip, br", expected: "br" },
  { label: "br, gzip", header: "br, gzip", expected: "br" },
  { label: "gzip", header: "gzip", expected: "gzip" },
  { label: "br;q=0, gzip", header: "br;q=0, gzip", expected: "gzip" },
  { label: "br;q=0.2, gzip;q=0.9", header: "br;q=0.2, gzip;q=0.9", expected: "gzip" },
  { label: "（不带该头）", header: undefined, expected: null },
  { label: "identity", header: "identity", expected: null },
  { label: "br;q=0, gzip;q=0", header: "br;q=0, gzip;q=0", expected: null },
];

it.each(NEGOTIATION_CASES)("标准 1：Accept-Encoding=$label 时首页 HTML、脚本、样式、字体的 content-encoding 为 $expected（null 表示不带该头并返回磁盘原文）", async ({ header, expected }) => {
  const root = makeDist();
  const app = await startApp(root);
  const actual: string[] = [];
  for (const path of NEGOTIATED_PATHS) {
    const res = await get(app, path, header);
    const got = await receive(res);
    const rawIsOriginal = got.raw.equals(disk(root, path));
    actual.push(`${path} -> ${String(res.status)} ${got.encoding ?? "(none)"}${expected === null ? ` raw-original=${String(rawIsOriginal)}` : ""}`);
  }
  expect(actual).toEqual(NEGOTIATED_PATHS.map((path) => `${path} -> 200 ${expected ?? "(none)"}${expected === null ? " raw-original=true" : ""}`));
});

it.each(["br", "gzip"])("标准 2：%s 压缩的首页（/、/index.html、SPA 路由）、脚本、样式、字体解压后与磁盘原文逐字节一致，content-length 等于实际传输字节数", async (encoding) => {
  const root = makeDist();
  const app = await startApp(root);
  const actual: object[] = [];
  const expected: object[] = [];
  for (const path of COMPRESSIBLE_PATHS) {
    const res = await get(app, path, encoding);
    const got = await receive(res);
    actual.push({ path, encoding: got.encoding, contentLength: res.headers.get("content-length"), sameAsDisk: got.decoded.equals(disk(root, path)) });
    expected.push({ path, encoding, contentLength: String(got.raw.length), sameAsDisk: true });
  }
  expect(actual).toEqual(expected);
});

it.each(["br", "gzip"])("标准 2：较大的可压缩主脚本经 %s 压缩后传输字节数不超过原文件大小的 0.35 倍，解压后与原文一致", async (encoding) => {
  const root = makeDist();
  const app = await startApp(root);
  const original = disk(root, `/${MAIN_JS}`);
  const got = await receive(await get(app, `/${MAIN_JS}`, encoding));
  expect(original.length).toBeGreaterThan(100_000);
  expect({
    encoding: got.encoding,
    sameAsDisk: got.decoded.equals(original),
    ratio: `${String(got.raw.length)}/${String(original.length)}`,
    atMost35Percent: got.raw.length <= original.length * 0.35,
  }).toMatchObject({ encoding, sameAsDisk: true, atMost35Percent: true });
});

it("标准 3：可压缩静态资源的压缩与未压缩响应都带 Vary: Accept-Encoding", async () => {
  const app = await startApp(makeDist());
  const missing: string[] = [];
  for (const header of ["br, gzip", "gzip", undefined, "identity"]) {
    for (const path of COMPRESSIBLE_PATHS) {
      const res = await get(app, path, header);
      if (!varyIncludesAcceptEncoding(res)) missing.push(`${path} [${header ?? "no accept-encoding"}] vary=${res.headers.get("vary") ?? "(none)"}`);
    }
  }
  expect(missing).toEqual([]);
});

it("标准 3：.png、.ico 带 Accept-Encoding: br, gzip 请求也不做内容编码，原样返回磁盘字节", async () => {
  const root = makeDist();
  const app = await startApp(root);
  const actual: string[] = [];
  for (const path of ["/icon-192.png", "/favicon.ico"]) {
    const res = await get(app, path, "br, gzip");
    const got = await receive(res);
    actual.push(`${path} -> ${String(res.status)} ${res.headers.get("content-type") ?? ""} ${got.encoding ?? "(none)"} raw-original=${String(got.raw.equals(disk(root, path)))}`);
  }
  expect(actual).toEqual([
    "/icon-192.png -> 200 image/png (none) raw-original=true",
    "/favicon.ico -> 200 image/x-icon (none) raw-original=true",
  ]);
});

/** 每条：路径、既有 content-type、标准 3 点名的缓存头（null 表示标准未点名，不比）。 */
const HEADER_EXPECTATIONS: ReadonlyArray<readonly [string, string, string | null]> = [
  ["/", HTML_TYPE, "no-store"],
  ["/index.html", HTML_TYPE, "no-store"],
  ["/projects/alpha", HTML_TYPE, "no-store"],
  ["/service-worker.js", JS_TYPE, "no-store"],
  ["/boot-fallback.js", JS_TYPE, null],
  ["/boot-fallback.css", CSS_TYPE, null],
  [`/${MAIN_JS}`, JS_TYPE, IMMUTABLE],
  [`/${MAIN_CSS}`, CSS_TYPE, IMMUTABLE],
  [`/${WOFF2}`, "font/woff2", IMMUTABLE],
  [`/${TTF}`, "font/ttf", IMMUTABLE],
];

function looseCspSources(policy: string): readonly string[] {
  return policy.split(";").flatMap((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/u);
    return sources.filter((s) => /^'unsafe-(?:inline|eval)'$/iu.test(s) || s.includes("*")).map((s) => `${name ?? ""} ${s}`);
  });
}

function describeHeaders(res: Response, path: string, compareCache: boolean): string {
  const h = res.headers;
  const csp = h.get("content-security-policy") ?? "";
  const strictCsp = ["default-src 'self'", "script-src 'self'", "object-src 'none'", "frame-ancestors 'none'"].every((d) => csp.includes(d)) && looseCspSources(csp).length === 0;
  const swAllowed = h.get("content-type") === JS_TYPE ? ` sw-allowed=${h.get("service-worker-allowed") ?? "(none)"}` : "";
  const cache = compareCache ? ` cache=${h.get("cache-control") ?? "(none)"}` : "";
  return `${path} ${String(res.status)} ${h.get("content-type") ?? ""}${cache} strict-csp=${String(strictCsp)} nosniff=${h.get("x-content-type-options") ?? ""} referrer=${h.get("referrer-policy") ?? ""}${swAllowed}`;
}

it.each([
  { label: "br, gzip", header: "br, gzip" },
  { label: "gzip", header: "gzip" },
  { label: "（不带该头）", header: undefined },
])("标准 3：Accept-Encoding=$label 时既有 content-type、严格 CSP、nosniff、no-referrer、脚本的 service-worker-allowed，以及 HTML 与 /service-worker.js 的 no-store、/assets/* 的 immutable 都不变", async ({ header }) => {
  const app = await startApp(makeDist());
  const actual: string[] = [];
  const expected: string[] = [];
  for (const [path, type, cache] of HEADER_EXPECTATIONS) {
    actual.push(describeHeaders(await get(app, path, header), path, cache !== null));
    const swAllowed = type === JS_TYPE ? " sw-allowed=/" : "";
    expected.push(`${path} 200 ${type}${cache === null ? "" : ` cache=${cache}`} strict-csp=true nosniff=nosniff referrer=no-referrer${swAllowed}`);
  }
  expect(actual).toEqual(expected);
});

it("标准 3：/health 的 buildId 仍按磁盘上首页与主脚本原文计算", async () => {
  const root = makeDist();
  const app = await startApp(root);
  await get(app, `/${MAIN_JS}`, "br, gzip");
  const res = await app.request("/health");
  const body = parseJson(await res.text(), z.looseObject({ buildId: z.string().nullable() }));
  const expectedBuildId = deriveBoardBuildId(disk(root, "/index.html").toString("utf8"), [disk(root, `/${MAIN_JS}`).toString("utf8")]);
  expect({ status: res.status, buildId: body.buildId }).toEqual({ status: 200, buildId: expectedBuildId });
  expect(expectedBuildId).toMatch(/^dist-[0-9a-f]{12}$/u);
});

/** 改写文件并把 mtime 往后拨，sameSize 时只改等长内容（rev-1 → rev-2）。 */
function rewrite(root: string, rel: string, sameSize: boolean): void {
  const file = join(root, rel);
  const before = readFileSync(file, "utf8");
  const bumped = new Date(statSync(file).mtimeMs + 60_000);
  writeFileSync(file, sameSize ? before.replace("rev-1", "rev-2") : `${before.replace("rev-1", "rev-2")}\n/* appended after rebuild */\n`);
  utimesSync(file, bumped, bumped);
}

const INVALIDATION_CASES = [
  { encoding: "br", sameSize: false, label: "内容、大小与 mtime 都变" },
  { encoding: "gzip", sameSize: false, label: "内容、大小与 mtime 都变" },
  { encoding: "br", sameSize: true, label: "大小不变、内容与 mtime 变" },
  { encoding: "gzip", sameSize: true, label: "大小不变、内容与 mtime 变" },
] as const;

it.each(INVALIDATION_CASES)("标准 4：$encoding — 同一静态文件更新后（$label）再带 Accept-Encoding 请求，解压得到最新内容而非陈旧缓存", async ({ encoding, sameSize }) => {
  const root = makeDist();
  const app = await startApp(root);
  const paths = ["/", "/index.html", `/${MAIN_JS}`, "/service-worker.js", `/${MAIN_CSS}`];
  const decodedText = async (): Promise<string[]> => {
    const out: string[] = [];
    for (const path of paths) {
      const got = await receive(await get(app, path, encoding));
      out.push(`${path} ${got.encoding ?? "(none)"} ${got.decoded.equals(disk(root, path)) ? "matches-disk" : "STALE"} ${got.decoded.toString("utf8").includes("rev-2") ? "rev-2" : "rev-1"}`);
    }
    return out;
  };
  expect(await decodedText()).toEqual(paths.map((path) => `${path} ${encoding} matches-disk rev-1`));
  for (const rel of ["index.html", MAIN_JS, "service-worker.js", MAIN_CSS]) rewrite(root, rel, sameSize);
  expect(await decodedText()).toEqual(paths.map((path) => `${path} ${encoding} matches-disk rev-2`));
});
