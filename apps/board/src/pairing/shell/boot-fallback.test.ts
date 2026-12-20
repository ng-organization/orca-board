// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const DISMISS_GLOBAL_KEY = "__ORCA_BOOT_FALLBACK_DISMISS__";
const FALLBACK_ID = "orca-board-boot-fallback";

const NON_MAIN_SUBRESOURCES = [
  { label: "<img> 图片", create: () => Object.assign(document.createElement("img"), { src: "/assets/avatar.png" }) },
  {
    label: '<link rel="stylesheet"> 样式表',
    create: () => Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/assets/index-style.css" }),
  },
  {
    label: '<link rel="icon"> 图标',
    create: () => Object.assign(document.createElement("link"), { rel: "icon", href: "/favicon.ico" }),
  },
  {
    label: '<link rel="apple-touch-icon"> 主屏幕图标',
    create: () => Object.assign(document.createElement("link"), { rel: "apple-touch-icon", href: "/apple-touch-icon.png" }),
  },
  {
    label: "<script> 非主脚本经典脚本",
    create: () => Object.assign(document.createElement("script"), { src: "/classic-helper.js" }),
  },
] as const;

function dismissInstalledFallback(): void {
  const dismiss: unknown = Reflect.get(window, DISMISS_GLOBAL_KEY);
  if (typeof dismiss === "function") Reflect.apply(dismiss, undefined, []);
  Reflect.deleteProperty(window, DISMISS_GLOBAL_KEY);
}

afterEach(() => {
  dismissInstalledFallback();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

async function setupPendingBoot(): Promise<HTMLElement> {
  vi.useFakeTimers();
  vi.spyOn(window, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
  document.documentElement.lang = "zh-CN";
  document.head.innerHTML = "";
  document.body.innerHTML = `<div id="orca-board-root"></div><div id="${FALLBACK_ID}" class="boot-fallback" role="alert" hidden></div>`;
  vi.resetModules();
  await import("./boot-fallback.ts");
  document.head.insertAdjacentHTML("beforeend", '<script type="module" src="/assets/index-test.js"></script>');
  const fallback = document.getElementById(FALLBACK_ID);
  if (fallback === null) throw new Error("fallback container missing");
  return fallback;
}

function readFallbackSummary(fallback: HTMLElement) {
  return {
    hidden: fallback.hidden,
    role: fallback.getAttribute("role"),
    showsSlowLoading: fallback.textContent.includes("正在加载"),
    showsFailed: fallback.textContent.includes("看板未完成加载"),
    hasButton: fallback.querySelector("button") !== null,
  };
}

const SLOW_NOTICE_SUMMARY = {
  hidden: false,
  role: "status",
  showsSlowLoading: true,
  showsFailed: false,
  hasButton: false,
} as const;

it.each(NON_MAIN_SUBRESOURCES)(
  "10 秒前未挂载期间，$label 触发 error 事件不切到「看板未完成加载」，到 10 秒仍进入慢网加载提示",
  async ({ create }) => {
    const fallback = await setupPendingBoot();
    const el = create();
    (el instanceof HTMLLinkElement ? document.head : document.body).appendChild(el);

    await vi.advanceTimersByTimeAsync(1_000);
    el.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(500);

    expect(fallback.hidden).toBe(true);
    expect(fallback.textContent).not.toContain("看板未完成加载");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(readFallbackSummary(fallback)).toEqual(SLOW_NOTICE_SUMMARY);
  },
);

it.each(NON_MAIN_SUBRESOURCES)(
  "慢网提示期间，$label 触发 error 事件不切到「看板未完成加载」",
  async ({ create }) => {
    const fallback = await setupPendingBoot();
    const el = create();
    (el instanceof HTMLLinkElement ? document.head : document.body).appendChild(el);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(readFallbackSummary(fallback)).toEqual(SLOW_NOTICE_SUMMARY);

    el.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readFallbackSummary(fallback)).toEqual(SLOW_NOTICE_SUMMARY);
  },
);

it("慢网提示期间若主脚本触发 error 事件，仍会切到「看板未完成加载」并提供重新载入按钮", async () => {
  const fallback = await setupPendingBoot();
  const mainScript = document.head.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  if (mainScript === null) throw new Error("main script missing");

  await vi.advanceTimersByTimeAsync(15_000);
  expect(fallback.getAttribute("role")).toBe("status");

  mainScript.dispatchEvent(new Event("error"));
  expect(fallback.hidden).toBe(false);
  expect(fallback.getAttribute("role")).toBe("alert");
  expect(fallback.textContent).toContain("看板未完成加载");
  expect(fallback.querySelector("button")?.textContent).toContain("重新载入");
});

it("重复执行启动兜底时通过既有 dismiss 句柄清理上一实例监听，不依赖自定义 reset 事件", async () => {
  vi.useFakeTimers();
  const removeSpy = vi.spyOn(window, "removeEventListener");
  try {
    await setupPendingBoot();
    vi.resetModules();
    await import("./boot-fallback.ts");

    const removedErrorCapture = removeSpy.mock.calls.some(([type, , options]) => type === "error" && options === true);
    expect(removedErrorCapture).toBe(true);
  } finally {
    removeSpy.mockRestore();
  }
});
