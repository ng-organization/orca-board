import { enMessages, enShellRecovery, zhCnMessages, zhCnShellRecovery } from "@orca-board/i18n";
import { afterEach, expect, it } from "vitest";
import { createBoardServiceWorkerController, type ServiceWorkerHost } from "./service-worker.ts";

const ORIGIN = ["http:", "", "sw-bilingual.local"].join("/");

const ZH_OVERRIDES = {
  "shell_recovery.sw_heading": "暂时连不上看板-甲 {hint}",
  "shell_recovery.sw_body": "当前无法获取最新页面资源-乙 {hint}",
  "shell_recovery.unreachable_heading": "连不上电脑-丙 {hint}",
  "shell_recovery.reload_action": "重新载入-丁 {hint}",
} as const;

const EN_OVERRIDES = {
  "shell_recovery.sw_heading": "Board is unavailable-A {hint}",
  "shell_recovery.sw_body": "Unable to load the latest board shell-B {hint}",
  "shell_recovery.unreachable_heading": "Cannot reach computer-C {hint}",
  "shell_recovery.reload_action": "Reload-D {hint}",
} as const;

const REAL = {
  zhHint: zhCnShellRecovery["shell_recovery.unreachable_tailscale_hint"],
  enHint: enShellRecovery["shell_recovery.unreachable_tailscale_hint"],
  zhUnreachableSwBody: zhCnShellRecovery["shell_recovery.unreachable_sw_body"],
  enUnreachableSwBody: enShellRecovery["shell_recovery.unreachable_sw_body"],
} as const;

const restoreEntries: Array<() => void> = [];

afterEach(() => {
  for (const restore of restoreEntries.splice(0).reverse()) restore();
});

function overrideEntries(dictionary: object, overrides: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(overrides)) {
    const original: unknown = Reflect.get(dictionary, key);
    if (!Reflect.set(dictionary, key, value)) throw new Error(`dictionary entry ${key} is not writable`);
    restoreEntries.push(() => { Reflect.set(dictionary, key, original); });
  }
}

function putLiteralHintsIntoNonPlaceholderEntries(): void {
  overrideEntries(zhCnShellRecovery, ZH_OVERRIDES);
  overrideEntries(zhCnMessages, ZH_OVERRIDES);
  overrideEntries(enShellRecovery, EN_OVERRIDES);
  overrideEntries(enMessages, EN_OVERRIDES);
}

const resolved = <T>(value: T): Promise<T> => Promise.resolve(value);

function emptyCacheStorage(): CacheStorage {
  const emptyBucket: Cache = {
    match: () => resolved(undefined),
    matchAll: () => resolved([]),
    keys: () => resolved([]),
    put: () => resolved(undefined),
    add: () => resolved(undefined),
    addAll: () => resolved(undefined),
    delete: () => resolved(false),
  };
  return {
    open: () => resolved(emptyBucket),
    keys: () => resolved([]),
    has: () => resolved(false),
    delete: () => resolved(false),
    match: () => resolved(undefined),
  };
}

async function fetchErrorPage(upstream: "network-error" | 503): Promise<{ readonly type: string; readonly html: string }> {
  const host: ServiceWorkerHost = {
    origin: ORIGIN,
    scriptPathname: "/service-worker.js",
    caches: emptyCacheStorage(),
    fetch: () => (upstream === "network-error"
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(Response.json({ code: "BACKEND_UNAVAILABLE" }, { status: 503 }))),
    skipWaiting: () => resolved(undefined),
    claimClients: () => resolved(undefined),
  };
  const controller = createBoardServiceWorkerController(host, "2026-12-19");
  const pending = controller.handleFetch(new Request(`${ORIGIN}/`, { headers: { accept: "text/html" } }), () => undefined);
  if (pending === null) throw new Error("service worker did not handle the navigation");
  const res = await pending;
  return { type: res.headers.get("content-type") ?? "", html: await res.text() };
}

function countTailscale(text: string): number {
  return text.split("Tailscale").length - 1;
}

it("#963 第 3 条：网络错误页里只有 unreachable_sw_body 的 {hint} 换成 Tailscale 提示，unreachable_heading 与 reload_action 里的字面量 {hint} 原样保留", async () => {
  putLiteralHintsIntoNonPlaceholderEntries();
  const page = await fetchErrorPage("network-error");

  expect(page.type).toContain("text/html");
  expect(page.html, "中文 unreachable_sw_body 的 {hint} 已换成 Tailscale 提示").toContain(
    REAL.zhUnreachableSwBody.replace("{hint}", REAL.zhHint),
  );
  expect(page.html, "英文 unreachable_sw_body 的 {hint} 已换成 Tailscale 提示").toContain(
    REAL.enUnreachableSwBody.replace("{hint}", REAL.enHint),
  );
  for (const key of ["shell_recovery.unreachable_heading", "shell_recovery.reload_action"] as const) {
    expect(page.html, `中文 ${key} 原样输出（字面量 {hint} 不被替换）`).toContain(ZH_OVERRIDES[key]);
    expect(page.html, `英文 ${key} 原样输出（字面量 {hint} 不被替换）`).toContain(EN_OVERRIDES[key]);
  }
  expect(countTailscale(page.html), "只有 unreachable_sw_body 中英各一处提 Tailscale").toBe(2);
});

it("#963 第 3 条：上游 503 错误页里 sw_heading、sw_body、reload_action 的字面量 {hint} 原样保留，全文不出现 Tailscale", async () => {
  putLiteralHintsIntoNonPlaceholderEntries();
  const page = await fetchErrorPage(503);

  expect(page.type).toContain("text/html");
  for (const key of ["shell_recovery.sw_heading", "shell_recovery.sw_body", "shell_recovery.reload_action"] as const) {
    expect(page.html, `中文 ${key} 原样输出（字面量 {hint} 不被替换）`).toContain(ZH_OVERRIDES[key]);
    expect(page.html, `英文 ${key} 原样输出（字面量 {hint} 不被替换）`).toContain(EN_OVERRIDES[key]);
  }
  expect(page.html, "电脑连得上时错误页不提 Tailscale").not.toContain("Tailscale");
});
