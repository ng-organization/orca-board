import { createHash } from "node:crypto";
import { API_PREFIX } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";

type HttpErrorPageKind = "forbidden" | "unavailable";

interface HttpErrorContextLike {
  readonly req: {
    readonly method: string;
    readonly path: string;
    header(name: string): string | undefined;
  };
  header(name: string, value: string): void;
  json(data: unknown, status: 403 | 503): Response;
}

const ERROR_PAGE_STYLE = [
  "*{box-sizing:border-box}",
  "html,body{margin:0;padding:0;background:#101114;color:#eeeeef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif}",
  "body{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:calc(24px + env(safe-area-inset-top,0px)) calc(20px + env(safe-area-inset-right,0px)) calc(24px + env(safe-area-inset-bottom,0px)) calc(20px + env(safe-area-inset-left,0px))}",
  ".card{width:100%;max-width:420px;background:#17191d;border:1px solid #2a2e37;border-radius:12px;padding:24px;display:flex;flex-direction:column;gap:14px}",
  "h1{margin:0;font-size:18px;line-height:1.35;font-weight:650;color:#eeeeef}",
  "p{margin:0;font-size:15px;line-height:1.6;color:#bcc0ca}",
  ".actions{padding-top:6px}",
  "a.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:120px;padding:10px 20px;border-radius:8px;background:#76a8ff;color:#0e1014;text-decoration:none;font-size:15px;font-weight:600}",
].join("");

const ERROR_PAGE_STYLE_HASH = `'sha256-${createHash("sha256").update(ERROR_PAGE_STYLE).digest("base64")}'`;

const ERROR_PAGE_CSP =
  `default-src 'none'; style-src ${ERROR_PAGE_STYLE_HASH}; base-uri 'none'; frame-ancestors 'none'`;

function resolveErrorPageLocale(acceptLanguage: string | undefined): Locale {
  if (acceptLanguage === undefined) return "zh-CN";
  const lower = acceptLanguage.toLowerCase();
  const enIdx = lower.search(/\ben\b/u);
  const zhIdx = lower.search(/\bzh\b/u);
  if (enIdx !== -1 && (zhIdx === -1 || enIdx < zhIdx)) {
    return "en";
  }
  return "zh-CN";
}

function isExcludedHtmlErrorPath(pathname: string): boolean {
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
    return true;
  }
  return pathname === "/health" || pathname.startsWith("/health/");
}

function isHtmlNavigationRequest(req: HttpErrorContextLike["req"]): boolean {
  if (req.method.toUpperCase() !== "GET") return false;
  if (isExcludedHtmlErrorPath(req.path)) return false;
  const accept = req.header("accept")?.toLowerCase() ?? "";
  return accept.includes("text/html");
}

function renderHtmlErrorPage(kind: HttpErrorPageKind, locale: Locale): string {
  const title = t(locale, kind === "forbidden" ? "shell_recovery.forbidden_title" : "shell_recovery.unavailable_title");
  const heading = t(locale, kind === "forbidden" ? "shell_recovery.forbidden_heading" : "shell_recovery.unavailable_heading");
  const body = t(locale, kind === "forbidden" ? "shell_recovery.forbidden_body" : "shell_recovery.unavailable_body");
  const action = t(locale, "shell_recovery.reload_action");
  return [
    "<!doctype html>",
    `<html lang="${locale}">`,
    "<head>",
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    '<meta name="color-scheme" content="dark" />',
    `<title>${title}</title>`,
    `<style>${ERROR_PAGE_STYLE}</style>`,
    "</head>",
    "<body>",
    '<main class="card" role="alert">',
    `<h1>${heading}</h1>`,
    `<p>${body}</p>`,
    `<div class="actions"><a class="btn" href="/">${action}</a></div>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("");
}

function buildHtmlErrorResponse(
  kind: HttpErrorPageKind,
  status: 403 | 503,
  acceptLanguage: string | undefined,
): Response {
  const locale = resolveErrorPageLocale(acceptLanguage);
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": ERROR_PAGE_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (status === 503) {
    headers["retry-after"] = "1";
  }
  return new Response(renderHtmlErrorPage(kind, locale), { status, headers });
}

export function buildBackendUnavailableResponse(c: HttpErrorContextLike): Response {
  if (isHtmlNavigationRequest(c.req)) {
    return buildHtmlErrorResponse("unavailable", 503, c.req.header("accept-language"));
  }
  c.header("retry-after", "1");
  return c.json(
    {
      code: "BACKEND_UNAVAILABLE",
      message: "BACKEND_UNAVAILABLE",
      data: { params: { retryAfterMs: 1000 }, retryable: true, aiHint: "retry_with_backoff" },
    },
    503,
  );
}

export function buildForbiddenHostResponse(c: HttpErrorContextLike): Response {
  if (isHtmlNavigationRequest(c.req)) {
    return buildHtmlErrorResponse("forbidden", 403, c.req.header("accept-language"));
  }
  return c.json(
    {
      code: "FORBIDDEN",
      message: "FORBIDDEN",
      data: {
        params: { identity: "owner", procedure: "host_check" },
        retryable: false,
        aiHint: "request_owner_action",
      },
    },
    403,
  );
}
