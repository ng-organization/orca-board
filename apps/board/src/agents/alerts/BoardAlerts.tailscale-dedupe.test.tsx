// @vitest-environment happy-dom
import { enMessages, enShellRecovery, zhCnMessages, zhCnShellRecovery, type Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  OfflineNoticeTailscaleHintContext,
  useOfflineNoticeShowsTailscaleHint,
} from "../../shared/shell/tailscale-hint-context.ts";
import { formatBoardApiError } from "../state/labels.ts";
import { BoardAlerts, doesOfflineNoticeShowTailscaleHint } from "./BoardAlerts.tsx";

const LOCALES = [
  {
    locale: "zh-CN",
    hint: zhCnShellRecovery["shell_recovery.unreachable_tailscale_hint"],
    offlineNotice: zhCnMessages["board.offline_notice"],
    errorBase: zhCnMessages["board.error_backend_unreachable"],
  },
  {
    locale: "en",
    hint: enShellRecovery["shell_recovery.unreachable_tailscale_hint"],
    offlineNotice: enMessages["board.offline_notice"],
    errorBase: enMessages["board.error_backend_unreachable"],
  },
] as const satisfies readonly {
  readonly locale: Locale;
  readonly hint: string;
  readonly offlineNotice: string;
  readonly errorBase: string;
}[];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setNavigatorOnline(online: boolean): void {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
}

function countTailscale(text: string): number {
  return text.split("Tailscale").length - 1;
}

function ContextProbe(props: { readonly locale: Locale }): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  return (
    <div data-testid="context-error">
      {formatBoardApiError(props.locale, "NETWORK_ERROR", {
        isHostUnreachable: true,
        suppressTailscaleHint,
      })}
    </div>
  );
}

it("doesOfflineNoticeShowTailscaleHint only returns true when offline notice is visible and host is unreachable", () => {
  expect(doesOfflineNoticeShowTailscaleHint({ versionMismatch: false, isOffline: true, isHostUnreachable: true })).toBe(true);
  expect(doesOfflineNoticeShowTailscaleHint({ versionMismatch: true, isOffline: true, isHostUnreachable: true })).toBe(false);
  expect(doesOfflineNoticeShowTailscaleHint({ versionMismatch: false, isOffline: false, isHostUnreachable: true })).toBe(false);
  expect(doesOfflineNoticeShowTailscaleHint({ versionMismatch: false, isOffline: true, isHostUnreachable: false })).toBe(false);
  expect(doesOfflineNoticeShowTailscaleHint({ versionMismatch: false, isOffline: true, isHostUnreachable: undefined })).toBe(false);
});

it.each(LOCALES)(
  "#968（$locale）：黄条已显示 Tailscale 提示时，红条保留基础报错且整个告警区 Tailscale 只出现一次（在线/离线均同）",
  ({ locale, hint, offlineNotice, errorBase }) => {
    for (const online of [true, false]) {
      setNavigatorOnline(online);
      const { container } = render(
        <BoardAlerts
          locale={locale}
          versionMismatch={false}
          isOffline
          isHostUnreachable
          activeError="NETWORK_ERROR"
          onDismissError={() => undefined}
        />,
      );
      const notice = screen.getByTestId("offline-notice").textContent;
      const banner = screen.getByTestId("error-banner").textContent;
      expect(notice).toContain(offlineNotice);
      expect(notice).toContain(hint);
      expect(banner).toContain(errorBase);
      expect(banner).not.toContain("Tailscale");
      expect(countTailscale(container.textContent)).toBe(1);
      cleanup();
    }
  },
);

it.each(LOCALES)(
  "#968（$locale）：黄条未显示时，红条仍保留 Tailscale 提示（不误删）",
  ({ locale, hint, errorBase }) => {
    setNavigatorOnline(true);
    render(
      <BoardAlerts
        locale={locale}
        versionMismatch={false}
        isOffline={false}
        isHostUnreachable
        activeError="NETWORK_ERROR"
        onDismissError={() => undefined}
      />,
    );
    const banner = screen.getByTestId("error-banner").textContent;
    expect(banner).toContain(errorBase);
    expect(banner).toContain(hint);
    expect(countTailscale(banner)).toBe(1);
  },
);

it.each(LOCALES)(
  "#968（$locale）：OfflineNoticeTailscaleHintContext 为 true 时抑制子组件重复拼接 Tailscale 提示，为 false 时照常拼接",
  ({ locale, hint, errorBase }) => {
    setNavigatorOnline(false);
    const { rerender } = render(
      <OfflineNoticeTailscaleHintContext value={true}>
        <ContextProbe locale={locale} />
      </OfflineNoticeTailscaleHintContext>,
    );
    expect(screen.getByTestId("context-error").textContent).toBe(errorBase);

    rerender(
      <OfflineNoticeTailscaleHintContext value={false}>
        <ContextProbe locale={locale} />
      </OfflineNoticeTailscaleHintContext>,
    );
    expect(screen.getByTestId("context-error").textContent).toContain(hint);
    expect(countTailscale(screen.getByTestId("context-error").textContent)).toBe(1);
  },
);
