// 页头「账号额度」页面测试共用：真的对话页和真的取数，只有接口和实时推送是假的，数得出取了几次额度。
// 钟是假的：settle 把页面上该到点的事都跑完；调用方自己 vi.useFakeTimers()。
import {
  AgentIdSchema, AgentSummarySchema, ConversationEventSchema, GetAgentQuotaOutputSchema, UNKNOWN_REASONS, type ConversationEvent,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { ComposerDraftStore } from "../../conversation/delivery/composer-draft-store.ts";
import { OutboundSendStore } from "../../conversation/delivery/outbound-send-store.ts";
import { ConversationView } from "../../conversation/messages/ConversationView.tsx";
import { makePage, replyBlock } from "../../conversation/session/conversation-fast-open-test-fixture.tsx";
import { AskDraftStore } from "../../questions/ask-user-draft.ts";
import { createQuestionStore } from "../../questions/question-store.ts";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { QueueStream } from "../conversation/board-conversation-test-fixture.ts";

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const NOW = "2026-12-23T01:00:00.000Z";
/** 单子上写定的词；契约还没加时，按契约挑也不会少了它们。 */
export const NEW_REASONS = [
  "remote_quota_not_queried", "account_not_identified", "account_label_unmapped", "account_not_listed",
  "session_quota_missing", "session_quota_unreadable", "session_quota_invalid", "session_quota_blocked",
] as const;

const NO_ACCOUNT = {
  agentId: AGENT_ID, provider: "claude_code", unavailableReason: null, accountId: null, slotNumber: null, shortName: null, poolKey: null,
  fiveHour: null, sevenDay: null, hasHighUsage: false, dataUpdatedAt: null, stale: false, fetchedAt: NOW, source: null, staleAt: null,
};

export const quotaUnavailable = (reason: string, extra: object = {}): object => ({ ...NO_ACCOUNT, status: "unavailable", unavailableReason: reason, ...extra });
export const quotaNotReported = (): object => ({ ...NO_ACCOUNT, provider: "other", status: "not_reported" });
export const quotaMatched = (usedPct: number, extra: object = {}): object => ({
  ...NO_ACCOUNT, status: "matched", accountId: "2", slotNumber: 2, shortName: "backup", source: "account_pool", dataUpdatedAt: NOW,
  fiveHour: { status: "measured", usedPct, resetsAt: null }, sevenDay: { status: "measured", usedPct: 11, resetsAt: null }, ...extra,
});

/** 契约里单个 AI 的额度收的每个原因。 */
export const AGENT_QUOTA_REASONS: readonly string[] = [
  ...new Set<string>([...UNKNOWN_REASONS.filter((word) => GetAgentQuotaOutputSchema.safeParse(quotaUnavailable(word)).success), ...NEW_REASONS]),
];

/** 额度接口怎么答：给对象就是 200；offline 连不上；pending 一直不回；数字是这个状态码的报错。 */
export type QuotaAnswer = object | "offline" | "pending" | number;

export interface QuotaPage {
  /** 从现在起额度接口改成这样答。 */
  readonly answer: (next: QuotaAnswer) => void;
  /** 到现在取过几次额度。 */
  readonly asks: () => number;
  readonly openDetails: () => Promise<void>;
  readonly closeDetails: () => Promise<void>;
  /** 收到这段对话的新用量。 */
  readonly reportUsage: () => Promise<void>;
  readonly returnToForeground: () => Promise<void>;
  /** 弹层里「账号额度」后面的字。 */
  readonly quotaText: () => string;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function replyWith(answer: QuotaAnswer): Promise<Response> {
  if (answer === "offline") return Promise.reject(new TypeError("Failed to fetch"));
  if (answer === "pending") return new Promise<Response>(() => undefined);
  if (typeof answer !== "number") return Promise.resolve(json(answer));
  const code = { 401: "UNAUTHORIZED", 426: "CONTRACT_VERSION_MISMATCH" }[answer] ?? "INTERNAL_SERVER_ERROR";
  return Promise.resolve(json({ defined: false, code, status: answer, message: code }, answer));
}

/** 让页面把手上的事做完：往前走一秒，分十小步，好让接口的回答一层层传到页面上。 */
export async function settle(ms = 1_000): Promise<void> {
  await act(async () => {
    for (let step = 0; step < 10; step += 1) await vi.advanceTimersByTimeAsync(ms / 10);
  });
}

const usage = (usedPct: number): object => ({
  modelId: null, modelShortName: null, modelFullName: null, effort: null, contextUsage: { usedTokens: usedPct * 2_000, maxTokens: 200_000, usedPct },
});

const nothing = (): void => undefined;
const NO_QUOTES: readonly never[] = [];

interface FakeApi {
  answer: QuotaAnswer;
  asks: number;
  readonly bundle: BoardApiClientBundle;
}

function createFakeApi(first: QuotaAnswer): FakeApi {
  const page = Object.assign({}, makePage(AGENT_ID, 1, [replyBlock("r1", "Checked all three logs.")]), { telemetry: usage(25) });
  const bundle = createBoardApiClient({
    baseUrl: "http://board.test", getToken: () => "tok-quota",
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (path === `/api/agents/${AGENT_ID}/conversation`) return Promise.resolve(json(page));
      if (path !== `/api/quota/agents/${AGENT_ID}`) return Promise.resolve(json({ message: "not found" }, 404));
      api.asks += 1;
      return replyWith(api.answer);
    },
  });
  const api: FakeApi = { answer: first, asks: 0, bundle };
  return api;
}

async function flipVisibility(): Promise<void> {
  for (const state of ["hidden", "visible"]) {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    fireEvent(document, new Event("visibilitychange"));
  }
  await settle();
}

async function clickButton(name: string | RegExp): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}

function readQuotaText(locale: Locale): string {
  const label = t(locale, "conversation.detail_account_quota");
  const text = screen.getByRole("dialog", { name: t(locale, "conversation.context_sheet_title") }).textContent;
  const at = text.indexOf(label);
  if (at < 0) throw new Error(`no quota row in the sheet: ${text}`);
  return text.slice(at + label.length).trim();
}

/** 打开这个 AI 的对话页，等它第一次取完额度。 */
export async function renderQuotaPage(first: QuotaAnswer, locale: Locale = "zh-CN", provider = "claude_code"): Promise<QuotaPage> {
  const api = createFakeApi(first);
  const events = new QueueStream<ConversationEvent>();
  const agent = AgentSummarySchema.parse({
    id: AGENT_ID, terminalId: AGENT_ID, machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", name: "worker-a",
    provider, status: "idle", waitingKind: null, turnSeq: 3, statusSince: NOW, activity: null, parentTerminalId: null, roleLabel: null, groupLabel: null,
  });
  const outbound = new OutboundSendStore(() => agent);
  const unsent = { composer: new ComposerDraftStore(), ask: new AskDraftStore(), outbound, hasUnsent: () => false, clearAll: nothing };
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversationView
        locale={locale} apiBundle={api.bundle} agentId={AGENT_ID} agent={agent} referenceNowMs={Date.parse(NOW)}
        conversationStreamAdapter={{ subscribeConversation: (...[, options]) => Promise.resolve(events.toIterable(options.signal)) }}
        questionsController={{
          snapshot: createQuestionStore().getSnapshot(), refresh: nothing, submitAnswer: nothing, dismissAgentFeedback: nothing,
          dismissListError: nothing, clearPostDenyPrompt: nothing,
        }}
        quotesController={{
          getQuotes: () => NO_QUOTES, addQuote: nothing, removeQuote: nothing, markQuotesSent: nothing, clearAll: nothing, unsent,
        }}
        onBack={nothing} onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
      />
    </QueryClientProvider>,
  );
  await settle();
  let seq = 1;
  return {
    onUnauthorized, onVersionMismatch, asks: () => api.asks,
    answer: (next) => { api.answer = next; },
    openDetails: () => clickButton(new RegExp(t(locale, "conversation.detail_context"), "iu")),
    closeDetails: () => clickButton(t(locale, "conversation.context_sheet_close")),
    reportUsage: async () => {
      seq += 1;
      events.push(ConversationEventSchema.parse({
        kind: "conversation_telemetry_updated", seq, serverTime: NOW, agentId: AGENT_ID, sessionId: "sess-fast-open", telemetry: usage(25 + seq),
      }));
      await settle();
    },
    returnToForeground: flipVisibility,
    quotaText: () => readQuotaText(locale),
  };
}
