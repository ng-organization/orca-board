import { createHash } from "node:crypto";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, deriveLocalProjectId, parseJson, type TailscaleHostStatus } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { EmptyHerdrClient } from "../testing/http-app-tailscale-test-fixture.ts";
import { createHttpApp } from "./http-app.ts";

// 验收 #816：标准 4（HTML 导航被 403 / 503 拒时给可读的 HTML 错误页，保留状态码与严格 CSP；接口、/health、
// 不要 HTML 的请求仍回原 JSON）、标准 5（错误页在 iPhone 上：视口、字号、安全区、≥44px 的触控高度）。
// 主屏幕独立窗口里没有地址栏和刷新按钮，裸 JSON 等于死胡同（#816 复现第 5 条）。

const TAILNET_HOST = ["m1", "tailnet-816", "ts", "net"].join(".");
const SAFARI_NAV_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const ACCEPT_LANGUAGE = { zh: "zh-CN,zh-Hans;q=0.9", en: "en-US,en;q=0.9" } as const;
const ErrorJsonSchema = z.looseObject({ code: z.string() });

interface HtmlErrorsFixture {
  request(path: string, headers: Readonly<Record<string, string>>, method?: string): Promise<Response>;
  close(): Promise<void>;
}

const fixtures: HtmlErrorsFixture[] = [];
afterEach(async () => { while (fixtures.length > 0) await fixtures.pop()?.close(); });

async function startFixture(hostStatus: TailscaleHostStatus): Promise<HtmlErrorsFixture> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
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
  const encoder = new TextEncoder();
  const app = createHttpApp({
    authService, boardService, logger, sseHeartbeatSeconds: 20,
    getAllowedHosts: () => new Set<string>(), getTailscaleHostStatus: () => hostStatus,
    readBoardStaticAsset: (pathname) => {
      if (pathname.endsWith(".css")) return { body: encoder.encode("body{margin:0}"), contentType: "text/css; charset=utf-8", cacheControl: "no-cache" };
      if (pathname.includes(".")) return null;
      return { body: encoder.encode('<!doctype html><div id="orca-board-root"></div>'), contentType: "text/html; charset=utf-8", cacheControl: "no-store" };
    },
  });
  const apiHeaders = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` };
  return {
    request: async (path, headers, method = "GET") => await app.request(`http://127.0.0.1:47821${path}`, {
      method, headers: { host: TAILNET_HOST, ...(path.startsWith("/api/") ? apiHeaders : {}), ...headers },
    }),
    async close() { await boardService.stop(); store.close(); },
  };
}

function cspProblems(policy: string | null): readonly string[] {
  if (policy === null || policy.trim() === "") return ["no content-security-policy"];
  return policy.split(";").flatMap((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/u);
    return sources.filter((s) => /^'unsafe-(?:inline|eval)'$/iu.test(s) || s.includes("*")).map((s) => `${name ?? ""} ${s}`);
  });
}

/** 一行描述一个响应：HTML 错误页记 html，JSON 记 json:<code>，别的记 other:<content-type>。 */
async function describeReply(res: Response): Promise<string> {
  const type = (res.headers.get("content-type") ?? "").toLowerCase().replace(/\s+/gu, " ");
  const body = await res.text();
  if (type === "text/html; charset=utf-8") return `${String(res.status)} html`;
  if (type.startsWith("application/json")) return `${String(res.status)} json:${parseJson(body, ErrorJsonSchema).code}`;
  return `${String(res.status)} other:${type}`;
}

const ROWS: ReadonlyArray<readonly [string, string, Readonly<Record<string, string>>, string]> = [
  ["GET", "/", { accept: SAFARI_NAV_ACCEPT }, "html"],
  ["GET", "/projects/alpha", { accept: SAFARI_NAV_ACCEPT }, "html"],
  ["GET", "/api/agents", { accept: SAFARI_NAV_ACCEPT }, "json"],
  ["GET", "/health", { accept: SAFARI_NAV_ACCEPT }, "json"],
  ["GET", "/", { accept: "application/json" }, "json"],
  ["GET", "/", { accept: "*/*" }, "json"],
  ["GET", "/", {}, "json"],
  ["POST", "/", { accept: SAFARI_NAV_ACCEPT }, "json"],
];

const CASES = [
  { label: "Host 被拒 403", status: 403, code: "FORBIDDEN", hostStatus: { status: "ready" } },
  { label: "后台暂不可用 503（Tailscale 主机名还在查）", status: 503, code: "BACKEND_UNAVAILABLE", hostStatus: { status: "pending" } },
] as const;

function hasInlineScript(html: string): boolean {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)].some((m) => !/\bsrc=/iu.test(m[1] ?? "") || (m[2] ?? "").trim() !== "");
}

function describeHtmlPageProblems(html: string, lang: keyof typeof ACCEPT_LANGUAGE): readonly string[] {
  const text = html.replace(/<style\b[\s\S]*?<\/style>/giu, " ").replace(/<[^>]*>/gu, " ");
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ["没有看得懂的中文提示", lang === "zh" && !/\p{Script=Han}{4,}/u.test(text)],
    ["没有看得懂的英文提示", lang === "en" && !/[A-Za-z]+(?:\s+[A-Za-z]+){2,}/u.test(text)],
    ["没有重新载入链接 <a href=\"/\">", !/<a\b[^>]*\bhref=(["'])\/\1/iu.test(html)],
    ["有内联 <script>", hasInlineScript(html)],
    ["有内联事件处理属性 on*=", /<[a-z][^>]*\son[a-z]+\s*=/iu.test(html)],
    ["把 Host 等请求细节写进了页面", html.includes(TAILNET_HOST) || html.includes("tailnet")],
  ];
  return checks.filter(([, bad]) => bad).map(([label]) => label);
}

it.each(CASES)("标准 4：$label 时，GET + Accept 含 text/html 的页面导航回可读 HTML 错误页（保留状态码），接口、/health、不要 HTML 的请求和非 GET 仍回原 JSON", async (c) => {
  const fixture = await startFixture(c.hostStatus);
  fixtures.push(fixture);
  const seen: string[] = [];
  for (const [method, path, headers] of ROWS) seen.push(`${method} ${path} accept=${headers["accept"] ?? "none"} -> ${await describeReply(await fixture.request(path, headers, method))}`);
  expect(seen).toEqual(ROWS.map(([method, path, headers, kind]) =>
    `${method} ${path} accept=${headers["accept"] ?? "none"} -> ${String(c.status)} ${kind === "html" ? "html" : `json:${c.code}`}`));

  const problems: string[] = [];
  for (const lang of ["zh", "en"] as const) {
    const res = await fixture.request("/", { accept: SAFARI_NAV_ACCEPT, "accept-language": ACCEPT_LANGUAGE[lang] });
    problems.push(...cspProblems(res.headers.get("content-security-policy")).map((p) => `${lang} CSP: ${p}`));
    problems.push(...describeHtmlPageProblems(await res.text(), lang).map((p) => `${lang}: ${p}`));
  }
  expect(problems).toEqual([]);
});

function toPx(value: string): number | null {
  const m = /^(-?\d*\.?\d+)(px|rem|em)$/u.exec(value.trim());
  if (m === null) return null;
  return Number(m[1]) * (m[2] === "px" ? 1 : 16);
}

/** 浏览器在严格 CSP 下真能用上的样式：CSP 里带了 hash/nonce 的内联 <style>，加上同一 Host 下取得到的 <link rel=stylesheet>。 */
async function effectiveCss(fixture: HtmlErrorsFixture, html: string, csp: string): Promise<string> {
  const styleSrc = /(?:^|;)\s*style-src\s+([^;]*)/iu.exec(csp)?.[1] ?? /(?:^|;)\s*default-src\s+([^;]*)/iu.exec(csp)?.[1] ?? "";
  const parts: string[] = [];
  for (const m of html.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/giu)) {
    const css = m[2] ?? "";
    const nonce = /\bnonce=["']([^"']+)["']/iu.exec(m[1] ?? "")?.[1];
    const hash = `'sha256-${createHash("sha256").update(css).digest("base64")}'`;
    if (styleSrc.includes(hash) || (nonce !== undefined && styleSrc.includes(`'nonce-${nonce}'`))) parts.push(css);
  }
  for (const m of html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/giu)) {
    const href = /\bhref=["']([^"']+)["']/iu.exec(m[0])?.[1];
    if (href === undefined) continue;
    const res = await fixture.request(new URL(href, "http://127.0.0.1:47821").pathname, { accept: "text/css,*/*;q=0.1" });
    if (res.ok && (res.headers.get("content-type") ?? "").includes("text/css")) parts.push(await res.text());
  }
  return parts.join("\n");
}

function describeMobileStyleProblems(html: string, css: string): readonly string[] {
  const viewport = /<meta\b[^>]*name=["']viewport["'][^>]*content=["']([^"']*)["']/iu.exec(html)?.[1] ?? "";
  const heights = [...css.matchAll(/(?:^|[;{\s])(?:min-height|height|min-block-size|block-size)\s*:\s*([^;}]+)/giu)].map((m) => toPx(m[1] ?? "") ?? 0);
  const fontSizes = [...css.matchAll(/font-size\s*:\s*([^;}]+)/giu)].map((m) => toPx(m[1] ?? ""));
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ["缺 width=device-width 视口，iPhone 上字会缩成一团", !viewport.includes("width=device-width")],
    ["浏览器能用上的样式里没有 ≥44px 的 min-height/height（重新载入按钮触控高度）", !heights.some((h) => h >= 44)],
    ["有小于 14px 的字号", fontSizes.some((px) => px !== null && px < 14)],
    ["viewport-fit=cover 却没用 env(safe-area-inset-*) 让出刘海和底部横条", viewport.includes("viewport-fit=cover") && !css.includes("env(safe-area-inset-")],
    ["用了 100dvh 却没配 100vh 兜底", css.includes("100dvh") && !css.includes("100vh")],
  ];
  return checks.filter(([, bad]) => bad).map(([label]) => label);
}

it.each(CASES)("标准 5：$label 的 HTML 错误页在严格 CSP 下真能拿到的样式满足 iPhone 常见坑（视口、字号 ≥14px、安全区、重新载入触控高度 ≥44px）", async (c) => {
  const fixture = await startFixture(c.hostStatus);
  fixtures.push(fixture);
  const res = await fixture.request("/", { accept: SAFARI_NAV_ACCEPT, "accept-language": ACCEPT_LANGUAGE.zh });
  const html = await res.text();
  expect(res.headers.get("content-type") ?? "").toMatch(/^text\/html/iu);
  expect(describeMobileStyleProblems(html, await effectiveCss(fixture, html, res.headers.get("content-security-policy") ?? ""))).toEqual([]);
});
