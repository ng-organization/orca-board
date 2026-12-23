// @vitest-environment happy-dom
// 验收：页头「模型与用量」里，没查到的写「查不到」加原因，跟「不报上下文用量」「还没回复过」分得开；AI 没报型号就没有模型那一行。
import { AgentSummarySchema, ConversationTelemetrySchema } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { ConversationHeaderBar } from "../../conversation/header/ConversationHeaderBar.tsx";
import { CONTEXT_REASONS, INTERNAL_TEXT_RE, MODEL_REASONS, inBothLocales } from "./unknown-reason-test-fixture.ts";

afterEach(cleanup);

const WORDS = {
  "zh-CN": { sheet: "模型与用量", model: "模型", unreported: /不报/u, trigger: /用量/u },
  en: { sheet: "Model & usage", model: "Model", unreported: /not report/iu, trigger: /context usage/iu },
} as const;

/** 打开「模型与用量」，返回弹层和圆圈按钮的读屏名。 */
async function openDetails(telemetry: object, locale: Locale, provider = "claude_code") {
  const user = userEvent.setup({ delay: null });
  const agent = AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", name: "worker-a",
    provider, status: "idle", waitingKind: null, turnSeq: 3, statusSince: "2026-12-23T00:50:00.000Z", activity: null,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  });
  const parsed = ConversationTelemetrySchema.parse({
    modelId: "claude-opus-5-5", modelShortName: "Opus 5.5", modelFullName: "Claude Opus 5.5", effort: null, contextUsage: null, ...telemetry,
  });
  render(
    <ConversationHeaderBar
      agent={agent} locale={locale} telemetry={parsed} quota={null} manualTerminalMode={false}
      referenceNowMs={Date.parse("2026-12-23T01:00:00.000Z")} onToggleSessions={() => undefined} onToggleTerminalMode={() => undefined}
    />,
  );
  const trigger = screen.getByRole("button", { name: WORDS[locale].trigger });
  const triggerName = trigger.getAttribute("aria-label") ?? "";
  await user.click(trigger);
  return { triggerName, sheet: await screen.findByRole("dialog", { name: WORDS[locale].sheet }) };
}

const NO_MODEL = { modelId: null, modelShortName: null, modelFullName: null };
const missing = (reason: string): object => ({ contextUsageMissing: { status: "unknown", reason } });

it.each(inBothLocales(CONTEXT_REASONS))("[页面] 上下文用量没查到 $reason（$locale）：写原因，不说成不报", async ({ reason, locale }) => {
  const { sheet, triggerName } = await openDetails(missing(reason), locale);
  expect(sheet.textContent).not.toMatch(WORDS[locale].unreported);
  expect(sheet.textContent).not.toMatch(INTERNAL_TEXT_RE);
  expect(triggerName).not.toMatch(WORDS[locale].unreported);
});

it.each(CONTEXT_REASONS)("[页面] 上下文用量没查到 %s：中文写「查不到」", async (reason) => {
  const { sheet } = await openDetails(missing(reason), "zh-CN");
  expect(sheet.textContent).toContain("查不到");
});

it("[页面] 上下文用量没查到：不同的原因写的是不同的话", async () => {
  const seen: string[] = [];
  for (const reason of CONTEXT_REASONS) {
    seen.push((await openDetails(missing(reason), "zh-CN")).sheet.textContent);
    cleanup();
  }
  expect(new Set(seen).size, seen.join("\n")).toBe(CONTEXT_REASONS.length);
});

it("[页面] Claude 还没回复过：不说不报，也不说查不到", async () => {
  const { sheet } = await openDetails({ contextUsageMissing: { status: "no_reply_yet" } }, "zh-CN");
  expect(sheet.textContent).not.toMatch(/不报|查不到/u);
});

it("[页面] agy 本来就不报上下文用量：带上新字段后照旧说不报", async () => {
  const { sheet } = await openDetails({ contextUsageMissing: { status: "not_reported" } }, "zh-CN", "agy");
  expect(sheet.textContent).toContain("不报上下文用量");
  expect(sheet.textContent).not.toContain("查不到");
});

it.each(["agy", "codex"])("[照旧][页面] %s 没有用量：说不报上下文用量，不说查不到", async (provider) => {
  const { sheet } = await openDetails({}, "zh-CN", provider);
  expect(sheet.textContent).toContain("不报上下文用量");
  expect(sheet.textContent).not.toContain("查不到");
});

it("[照旧][页面] 有用量的照样写数字", async () => {
  const { sheet } = await openDetails({ contextUsage: { usedTokens: 50_000, maxTokens: 200_000, usedPct: 25 } }, "zh-CN");
  expect(sheet.textContent).toContain("50k / 200k");
  expect(sheet.textContent).not.toMatch(/不报|查不到/u);
});

it.each(["zh-CN", "en"] as const)("[页面] AI 没报型号（%s）：详情里没有模型那一行", async (locale) => {
  const { sheet } = await openDetails(NO_MODEL, locale, "agy");
  expect(within(sheet).queryByText(WORDS[locale].model)).toBeNull();
});

it.each(inBothLocales(MODEL_REASONS))("[页面] 型号没查到 $reason（$locale）：有模型那一行，写原因", async ({ reason, locale }) => {
  const plain = (await openDetails(NO_MODEL, locale)).sheet.textContent;
  cleanup();
  const { sheet } = await openDetails({ ...NO_MODEL, modelUnknownReason: reason }, locale);
  expect(within(sheet).getByText(WORDS[locale].model)).toBeTruthy();
  expect(sheet.textContent).not.toBe(plain);
  expect(sheet.textContent).not.toMatch(INTERNAL_TEXT_RE);
});

it.each(MODEL_REASONS)("[页面] 型号没查到 %s：中文写「查不到」", async (reason) => {
  const { sheet } = await openDetails({ ...NO_MODEL, modelUnknownReason: reason }, "zh-CN");
  expect(sheet.textContent).toContain("查不到");
});
