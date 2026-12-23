// #1487 左栏与对话页头验收单测共用夹具：提供统一的 AgentSummary 构造、左栏行与对话页头挂载、可见文字提取与叶节点定位。
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import { ConversationHeaderBar } from "../../conversation/header/ConversationHeaderBar.tsx";
import { setViewport } from "../board-alerts/board-alerts-render-test-fixture.tsx";

const SIDEBAR_TEST_NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
export const SIDEBAR_TEST_PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";
export const SIDEBAR_DESKTOP_WIDTH = 1280;
export const SIDEBAR_PHONE_WIDTH = 390;

export function isoMinutesBeforeNow(minutes: number): string {
  return new Date(SIDEBAR_TEST_NOW_MS - minutes * 60_000).toISOString();
}

export function makeSidebarAgentSummary(
  idSuffix: string,
  overrides: Readonly<Record<string, unknown>>,
): AgentSummary {
  const id = `m1:${idSuffix}`;
  return AgentSummarySchema.parse({
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: SIDEBAR_TEST_PROJECT_ID,
    name: "worker-alpha",
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: isoMinutesBeforeNow(60),
    lastActivityAt: isoMinutesBeforeNow(3),
    waitingOn: null,
    anomaly: null,
    activity: null,
    turnSeq: 2,
    conversationSeq: 2,
    parentTerminalId: null,
    roleLabel: "worker.simple",
    groupLabel: null,
    ...overrides,
  });
}

export function visibleTextOf(root: Element): string {
  const clone = root.cloneNode(true);
  if (!(clone instanceof Element)) return "";
  for (const hidden of clone.querySelectorAll('.sr-only, [hidden], [aria-hidden="true"]')) {
    hidden.remove();
  }
  return clone.textContent.replace(/\s+/gu, " ").trim();
}

export function countTextOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

export function findLeafElementByText(root: Element, text: string, exact = true): HTMLElement {
  const matches = (el: Element): boolean =>
    exact ? el.textContent.trim() === text : el.textContent.includes(text);
  const match = [...root.querySelectorAll<HTMLElement>("*")].find(
    (el) => matches(el) && [...el.children].every((child) => !matches(child)),
  );
  if (match === undefined) {
    throw new Error(`Missing leaf "${text}" in "${root.textContent}"`);
  }
  return match;
}

export function renderSidebarRowElement(options: {
  readonly width: number;
  readonly agent: AgentSummary;
  readonly locale?: Locale;
  readonly isSelected?: boolean;
  readonly stallMinutes?: number;
}): HTMLElement {
  cleanup();
  setViewport(options.width, 844);
  render(
    <section className="rounded-xl bg-bg-subtle p-1.5">
      <ul role="tree">
        <AgentRow
          locale={options.locale ?? "zh-CN"}
          agent={options.agent}
          isSidebar
          referenceNowMs={SIDEBAR_TEST_NOW_MS}
          stallMinutes={options.stallMinutes ?? 20}
          isSelected={options.isSelected ?? false}
          tabIndex={0}
          onSelectAgent={() => undefined}
          onMarkReadAgent={() => undefined}
        />
      </ul>
    </section>,
  );
  return screen.getByRole("treeitem");
}

export function renderConversationHeaderElement(
  agent: AgentSummary,
  locale: Locale = "zh-CN",
  stallMinutes = 20,
): HTMLElement {
  cleanup();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={null}>
        <ConversationHeaderBar
          locale={locale}
          agent={agent}
          referenceNowMs={SIDEBAR_TEST_NOW_MS}
          stallMinutes={stallMinutes}
          manualTerminalMode={false}
          onToggleSessions={() => undefined}
          onToggleTerminalMode={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
  const header = document.querySelector("header");
  if (header === null) throw new Error("Missing conversation header element");
  return header;
}
