// @vitest-environment happy-dom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  countQuotaAlertDots,
  getContextTrigger,
  makeAgent,
  makeQuota,
  makeTelemetry,
  openContextDetails,
  renderBar,
  setViewportDesktop,
} from "./context-usage-test-fixture.tsx";

beforeEach(() => {
  setViewportDesktop(true);
});

afterEach(() => {
  cleanup();
});

function agyThirdPartyQuota(overrides: Readonly<Record<string, unknown>> = {}) {
  return makeQuota({
    provider: "agy", accountId: "7", slotNumber: 7, shortName: "agy-pro-07", poolKey: "third_party",
    fiveHour: { status: "measured", usedPct: 37, resetsAt: "2026-12-19T10:00:00.000Z" },
    sevenDay: { status: "measured", usedPct: 64, resetsAt: "2026-12-22T08:00:00.000Z" },
    hasHighUsage: false,
    ...overrides,
  });
}

it.each([
  { usedPct: 24, usedTokens: 240_000, ratio: "240k / 1M", arc: "stroke-accent", label: "text-text-primary", desktop: true },
  { usedPct: 78, usedTokens: 780_000, ratio: "780k / 1M", arc: "stroke-status-waiting-fg", label: "text-status-waiting-fg", desktop: false },
  { usedPct: 93, usedTokens: 930_000, ratio: "930k / 1M", arc: "stroke-danger-solid", label: "text-danger-fg", desktop: false },
])("colors an agy context ring at $usedPct% with $arc and lists usage and quota in the details", (c) => {
  setViewportDesktop(c.desktop);
  renderBar({
    agent: makeAgent({ provider: "agy" }),
    telemetry: makeTelemetry({ contextUsage: { usedTokens: c.usedTokens, maxTokens: 1_000_000, usedPct: c.usedPct } }),
    quota: agyThirdPartyQuota(),
  });
  const trigger = getContextTrigger();
  expect(trigger.querySelectorAll(`circle.${c.arc}`)).toHaveLength(1);
  expect(screen.getByText(`${String(c.usedPct)}%`).classList.contains(c.label)).toBe(true);
  const text = openContextDetails().textContent;
  expect(["Claude Opus 5.5", c.ratio, "37%", "64%"].filter((piece) => !text.includes(piece))).toEqual([]);
  expect(text).not.toMatch(/不报上下文用量|—/u);
});

it("draws a dashed gray ring without any percentage when context usage is not reported", () => {
  renderBar({ telemetry: makeTelemetry({ contextUsage: null }) });
  const trigger = getContextTrigger();
  expect(trigger.textContent).toBe("—");
  expect(trigger.querySelectorAll("circle")).toHaveLength(1);
  expect(trigger.querySelectorAll("circle.stroke-border-strong[stroke-dasharray]")).toHaveLength(1);
});

it.each([
  { locale: "zh-CN", title: "模型与用量", pieces: ["模型", "思考强度·超高", "上下文用量", "237k / 1M", "账号额度", "#2 · claude-pro", "5 小时81%", "7 天40%"] },
  { locale: "en", title: "Model & usage", pieces: ["Model", "XHigh", "Context usage", "237k / 1M", "Account quota", "#2 · claude-pro", "5h81%", "7d40%"] },
] as const)("titles the details and labels both quota windows in $locale", ({ locale, title, pieces }) => {
  renderBar({ locale, telemetry: makeTelemetry(), quota: makeQuota() });
  const dialog = openContextDetails();
  expect(screen.getByRole("dialog", { name: title })).toBe(dialog);
  expect(pieces.filter((piece) => !dialog.textContent.includes(piece))).toEqual([]);
  expect(locale === "en" && /\p{Script=Han}/u.test(dialog.textContent)).toBe(false);
});

it.each([
  { locale: "zh-CN", hint: "agy 不报上下文用量", pool: "第三方模型", unlimited: "5 小时不限" },
  { locale: "en", hint: "agy does not report context usage", pool: "Third-party", unlimited: "5hUnlimited" },
] as const)("shows unlimited windows, the third-party pool and the agy context hint in $locale", ({ locale, hint, pool, unlimited }) => {
  renderBar({
    locale,
    agent: makeAgent({ provider: "agy" }),
    telemetry: makeTelemetry({ contextUsage: null }),
    quota: agyThirdPartyQuota({ shortName: null, fiveHour: { status: "unlimited" } }),
  });
  const text = openContextDetails().textContent;
  expect([hint, `#7${pool}`, unlimited].filter((piece) => !text.includes(piece))).toEqual([]);
});

const NO_ACCOUNT = { accountId: null, slotNumber: null, shortName: null, fiveHour: null, sevenDay: null, hasHighUsage: false };

it.each([
  { what: "unconfigured quota command (zh-CN)", locale: "zh-CN", quota: { ...NO_ACCOUNT, status: "unavailable", unavailableReason: "not_configured" }, section: "账号额度查不到 · 未配置" },
  { what: "unconfigured quota command (en)", locale: "en", quota: { ...NO_ACCOUNT, status: "unavailable", unavailableReason: "not_configured" }, section: "Account quotaUnavailable · Not configured" },
  { what: "rate-limited account", locale: "zh-CN", quota: { status: "unavailable", unavailableReason: "rate_limited", fiveHour: null, sevenDay: null, hasHighUsage: false }, section: "账号额度#2 · claude-pro查不到 · 请求受限" },
  { what: "unidentified account (zh-CN)", locale: "zh-CN", quota: { ...NO_ACCOUNT, status: "unavailable", unavailableReason: "account_not_identified" }, section: "账号额度查不到 · 认不出用的是哪个账号" },
  { what: "unidentified account (en)", locale: "en", quota: { ...NO_ACCOUNT, status: "unavailable", unavailableReason: "account_not_identified" }, section: "Account quotaUnavailable · Cannot tell which account is in use" },
] as const)("ends the details with the quota state of an $what", ({ locale, quota, section }) => {
  renderBar({ locale, telemetry: makeTelemetry(), quota: makeQuota(quota) });
  expect(countQuotaAlertDots(getContextTrigger())).toBe(0);
  expect(openContextDetails().textContent.endsWith(section)).toBe(true);
});

it.each([
  { usedPct: 79.9, shown: "79%", hasHighUsage: false, dots: 0, name: "上下文用量 24%，查看模型与账号额度", red: false },
  { usedPct: 80, shown: "80%", hasHighUsage: true, dots: 1, name: "上下文用量 24%，账号 5 小时 额度已用 80%", red: true },
])("marks high quota usage at $usedPct% with $dots dot(s) and the matching accessible name", (c) => {
  renderBar({
    telemetry: makeTelemetry(),
    quota: makeQuota({ fiveHour: { status: "measured", usedPct: c.usedPct, resetsAt: null }, hasHighUsage: c.hasHighUsage }),
  });
  expect(countQuotaAlertDots(screen.getByRole("button", { name: c.name }))).toBe(c.dots);
  openContextDetails();
  expect(screen.getByText(c.shown).classList.contains("text-danger-fg")).toBe(c.red);
});
