import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { describeCspProblems, startPwaServer } from "./board-pwa-shell-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #572 验收第 1 条（manifest、图标、index.html）和第 4 条（外壳和接口响应的 CSP）。
// 全部不带凭证、不带 cookie 地直接向后台要，读的是后台发出来的东西：状态码、类型、响应头、内容。
// manifest 的地址从首页的 <link rel="manifest"> 读，图标从 manifest 和首页的 icon / apple-touch-icon 链接读。

let rootDir: string | null = null;
let server: RunningServer | null = null;

beforeAll(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "orca-board-pwa-572-int-"));
  server = await startPwaServer(rootDir);
});

afterAll(async () => {
  if (server !== null) await server.stop();
  if (rootDir !== null) rmSync(rootDir, { recursive: true, force: true });
});

function baseUrl(): string {
  if (server === null) throw new Error("server did not start");
  return server.baseUrl;
}

interface Fetched {
  readonly url: string;
  readonly status: number;
  readonly mediaType: string;
  readonly csp: string | null;
  readonly body: Uint8Array;
}

async function getWithoutCredential(pathOrUrl: string): Promise<Fetched> {
  const url = new URL(pathOrUrl, baseUrl()).toString();
  const res = await fetch(url);
  const contentType = res.headers.get("content-type") ?? "";
  return {
    url,
    status: res.status,
    mediaType: (contentType.split(";")[0] ?? "").trim().toLowerCase(),
    csp: res.headers.get("content-security-policy"),
    body: new Uint8Array(await res.arrayBuffer()),
  };
}

function text(fetched: Fetched): string {
  return new TextDecoder().decode(fetched.body);
}

type Attrs = Readonly<Record<string, string>>;

function tagsOf(html: string, tag: string): readonly Attrs[] {
  const found: Attrs[] = [];
  for (const match of html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "giu"))) {
    const attrs: Record<string, string> = {};
    for (const attr of (match[1] ?? "").matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu)) {
      const name = (attr[1] ?? "").toLowerCase();
      attrs[name] = attr[2] ?? attr[3] ?? attr[4] ?? "";
    }
    found.push(attrs);
  }
  return found;
}

function relTokens(attrs: Attrs): readonly string[] {
  return (attrs["rel"] ?? "").toLowerCase().split(/\s+/u).filter((token) => token.length > 0);
}

async function readIndexHtml(): Promise<string> {
  const index = await getWithoutCredential("/");
  expect(index.status, "不带凭证取首页").toBe(200);
  return text(index);
}

function manifestHrefOf(html: string): string {
  const links = tagsOf(html, "link").filter((attrs) => relTokens(attrs).includes("manifest"));
  expect(links.length, "index.html 里有 <link rel=\"manifest\">").toBe(1);
  return links[0]?.["href"] ?? "";
}

const ManifestSchema = z.looseObject({
  display: z.string().optional(),
  icons: z.array(z.looseObject({ src: z.string(), sizes: z.string().optional(), type: z.string().optional() })).optional(),
});

async function readManifest(html: string): Promise<{ readonly fetched: Fetched; readonly manifest: z.infer<typeof ManifestSchema> }> {
  const fetched = await getWithoutCredential(manifestHrefOf(html));
  expect(fetched.status, `不带凭证取 manifest（${fetched.url}）`).toBe(200);
  return { fetched, manifest: parseJson(text(fetched), ManifestSchema) };
}

function iconUrlsOf(html: string, manifestUrl: string, manifest: z.infer<typeof ManifestSchema>): readonly string[] {
  const fromManifest = (manifest.icons ?? []).map((icon) => new URL(icon.src, manifestUrl).toString());
  const fromHtml = tagsOf(html, "link")
    .filter((attrs) => relTokens(attrs).some((rel) => rel === "icon" || rel === "apple-touch-icon"))
    .map((attrs) => new URL(attrs["href"] ?? "", baseUrl()).toString());
  return [...new Set([...fromManifest, ...fromHtml])];
}

/** PNG 的实际宽高（读文件头），不是 PNG 时为 null。 */
function pngSize(body: Uint8Array): string | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (body.length < 24 || signature.some((byte, i) => body[i] !== byte)) return null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  return `${String(view.getUint32(16))}x${String(view.getUint32(20))}`;
}

it("第 1 条：index.html 里有 manifest 链接，viewport 里有 viewport-fit=cover", async () => {
  const html = await readIndexHtml();
  expect(manifestHrefOf(html).length, "manifest 链接有地址").toBeGreaterThan(0);
  const viewports = tagsOf(html, "meta").filter((attrs) => (attrs["name"] ?? "").toLowerCase() === "viewport");
  expect(viewports.length, "index.html 里有一个 viewport meta").toBe(1);
  const viewportParts = (viewports[0]?.["content"] ?? "").split(",").map((part) => part.replace(/\s+/gu, "").toLowerCase());
  expect(viewportParts, "viewport 里有 viewport-fit=cover").toContain("viewport-fit=cover");
});

it("第 1 条：不带凭证取 manifest：200，类型 application/manifest+json，display 为 standalone，图标有 192 和 512 两种尺寸", async () => {
  const { fetched, manifest } = await readManifest(await readIndexHtml());
  expect(fetched.mediaType, "manifest 的 content-type").toBe("application/manifest+json");
  expect(manifest.display, "manifest 的 display").toBe("standalone");
  const sizes = (manifest.icons ?? []).flatMap((icon) => (icon.sizes ?? "").toLowerCase().split(/\s+/u));
  expect(sizes, "manifest 图标里有 192x192").toContain("192x192");
  expect(sizes, "manifest 图标里有 512x512").toContain("512x512");
});

it("第 1 条：manifest 和首页引用的图标不带凭证都能取到（200），PNG 图标的实际尺寸与标注一致", async () => {
  const html = await readIndexHtml();
  const { fetched: manifestFetched, manifest } = await readManifest(html);
  const iconUrls = iconUrlsOf(html, manifestFetched.url, manifest);
  expect(iconUrls.length, "至少有一个图标").toBeGreaterThan(0);
  const failed: string[] = [];
  for (const url of iconUrls) {
    const icon = await getWithoutCredential(url);
    if (icon.status !== 200) failed.push(`${url}: ${String(icon.status)}`);
  }
  expect(failed, "不带凭证取不到的图标").toEqual([]);

  const mismatched: string[] = [];
  for (const icon of manifest.icons ?? []) {
    const declared = (icon.sizes ?? "").toLowerCase().split(/\s+/u).filter((size) => /^\d+x\d+$/u.test(size));
    const actual = pngSize((await getWithoutCredential(new URL(icon.src, manifestFetched.url).toString())).body);
    if (actual !== null && declared.length > 0 && !declared.includes(actual)) mismatched.push(`${icon.src}: 标 ${declared.join(" ")}，实际 ${actual}`);
  }
  expect(mismatched, "实际尺寸和 manifest 标注不一致的 PNG 图标").toEqual([]);
});

it("第 4 条：外壳响应（首页、manifest、图标、脚本、样式）都带 CSP，里面没有 unsafe-inline、unsafe-eval，也没有 * 来源", async () => {
  const html = await readIndexHtml();
  const { fetched: manifestFetched, manifest } = await readManifest(html);
  const scripts = tagsOf(html, "script").map((attrs) => attrs["src"]).filter((src): src is string => src !== undefined);
  const styles = tagsOf(html, "link")
    .filter((attrs) => relTokens(attrs).some((rel) => rel === "stylesheet" || rel === "modulepreload"))
    .map((attrs) => attrs["href"] ?? "");
  expect(scripts.length, "首页至少引用一个脚本").toBeGreaterThan(0);
  const shellUrls = [...new Set(["/", manifestFetched.url, ...iconUrlsOf(html, manifestFetched.url, manifest), ...scripts, ...styles]
    .map((path) => new URL(path, baseUrl()).toString()))];

  const problems: string[] = [];
  for (const url of shellUrls) {
    const fetched = await getWithoutCredential(url);
    if (fetched.status !== 200) {
      problems.push(`${url}: 不带凭证取到 ${String(fetched.status)}`);
      continue;
    }
    problems.push(...describeCspProblems(url, fetched.csp));
  }
  const metaPolicies = tagsOf(html, "meta").filter((attrs) => (attrs["http-equiv"] ?? "").toLowerCase() === "content-security-policy");
  for (const meta of metaPolicies) problems.push(...describeCspProblems("index.html <meta http-equiv>", meta["content"] ?? ""));
  expect(problems, "外壳响应的 CSP 问题").toEqual([]);
});

it("第 4 条：接口响应（200、401、404）都带 CSP，里面没有 unsafe-inline、unsafe-eval，也没有 * 来源", async () => {
  const owner = server?.ownerToken ?? "";
  const cases = [
    { label: "GET /api/agents（带凭证）", path: "/api/agents", token: owner, status: 200 },
    { label: "GET /api/agents（不带凭证）", path: "/api/agents", token: null, status: 401 },
    { label: "GET /api/no-such-endpoint-572（带凭证）", path: "/api/no-such-endpoint-572", token: owner, status: 404 },
  ] as const;
  const problems: string[] = [];
  for (const entry of cases) {
    const res = await fetch(new URL(entry.path, baseUrl()), {
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        ...(entry.token !== null ? { authorization: `Bearer ${entry.token}` } : {}),
      },
    });
    await res.arrayBuffer();
    expect(res.status, `${entry.label} 的状态码`).toBe(entry.status);
    problems.push(...describeCspProblems(entry.label, res.headers.get("content-security-policy")));
  }
  expect(problems, "接口响应的 CSP 问题").toEqual([]);
});
