// @vitest-environment happy-dom
// #963 第 1 条：看板错误横幅里的「连不上后台」不能不经判定就提 Tailscale；
// 判定为连不上电脑时，要用统一词条 shell_recovery.unreachable_tailscale_hint，不另写一套说法。
// 只看渲染出来的界面文字和现有统一词条，不依赖内部函数名或新增词条名。
import { enMessages, enShellRecovery, zhCnMessages, zhCnShellRecovery, type Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardAlerts } from "./BoardAlerts.tsx";

const LOCALES = [
  { locale: "zh-CN", hint: zhCnShellRecovery["shell_recovery.unreachable_tailscale_hint"] },
  { locale: "en", hint: enShellRecovery["shell_recovery.unreachable_tailscale_hint"] },
] as const satisfies readonly { readonly locale: Locale; readonly hint: string }[];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setNavigatorOnline(online: boolean): void {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
}

function renderNetworkErrorBanner(locale: Locale, isHostUnreachable: boolean | undefined): string {
  const { container } = render(
    <BoardAlerts
      locale={locale}
      versionMismatch={false}
      isOffline={false}
      {...(isHostUnreachable !== undefined ? { isHostUnreachable } : {})}
      activeError="NETWORK_ERROR"
      onDismissError={() => undefined}
    />,
  );
  const text = container.textContent;
  expect(text.trim().length).toBeGreaterThan(0);
  return text;
}

function countTailscale(text: string): number {
  return text.split("Tailscale").length - 1;
}

it.each(LOCALES)(
  "#963 第 1 条（$locale）：联网且未判定连不上电脑时，NETWORK_ERROR 横幅不提 Tailscale（isHostUnreachable=false 与未传都一样）",
  ({ locale }) => {
    setNavigatorOnline(true);
    expect(renderNetworkErrorBanner(locale, false)).not.toContain("Tailscale");
    cleanup();
    expect(renderNetworkErrorBanner(locale, undefined)).not.toContain("Tailscale");
  },
);

it.each(LOCALES)(
  "#963 第 1 条（$locale）：判定连不上电脑时，NETWORK_ERROR 横幅带统一词条 unreachable_tailscale_hint 原文，且只提一次 Tailscale",
  ({ locale, hint }) => {
    setNavigatorOnline(true);
    const text = renderNetworkErrorBanner(locale, true);
    expect(text).toContain(hint);
    expect(countTailscale(text)).toBe(1);
  },
);

it.each(LOCALES)(
  "#963 第 1 条（$locale）：手机离线（navigator.onLine=false）时，NETWORK_ERROR 视为连不上电脑，带同一条统一词条",
  ({ locale, hint }) => {
    setNavigatorOnline(false);
    const notJudged = renderNetworkErrorBanner(locale, undefined);
    expect(notJudged).toContain(hint);
    expect(countTailscale(notJudged)).toBe(1);
    cleanup();
    const judged = renderNetworkErrorBanner(locale, true);
    expect(judged).toContain(hint);
    expect(countTailscale(judged)).toBe(1);
  },
);

it("#963 第 1 条：中英两份 board.error_backend_unreachable 词条本身不写死 Tailscale", () => {
  expect(zhCnMessages["board.error_backend_unreachable"]).not.toContain("Tailscale");
  expect(enMessages["board.error_backend_unreachable"]).not.toContain("Tailscale");
});
