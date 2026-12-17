// Acceptance tests for #488 (reply Markdown): shared fixture.
// Renders the real conversation list with arbitrary blocks and only exposes what is visible
// from outside (DOM per block test id, the onQuote spy). No assumption about how replies are rendered.
import { AgentIdSchema, GetConversationOutputSchema } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, type RenderResult } from "@testing-library/react";
import type { Mock } from "vitest";
import { vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

type RawBlock = Readonly<Record<string, unknown>> & { readonly id: string; readonly kind: string };

const SESSION_ID = "sess-md";
const AGENT_ID = "m1:t1";

export function replyBlock(id: string, text: string, fullOutputId: string | null = null): RawBlock {
  return { id, kind: "assistant_reply", text, isError: false, truncated: fullOutputId !== null, outputId: fullOutputId };
}

export function ownerBlock(id: string, text: string): RawBlock {
  return { id, kind: "owner_message", text, imageCount: 0, truncated: false, outputId: null };
}

export function thinkingBlock(id: string, text: string): RawBlock {
  return { id, kind: "thinking", text, truncated: false, outputId: null };
}

export function toolBlock(id: string, outputPreview: string): RawBlock {
  return {
    id, kind: "tool_call", toolCallId: `tc-${id}`, toolName: "Bash", status: "succeeded", summary: "run a command",
    inputPreview: null, inputTruncated: false, inputOutputId: null, fileDiff: null,
    outputPreview, outputTruncated: false, outputTotalBytes: outputPreview.length, outputId: null,
  };
}

function timestampAt(index: number): string {
  return new Date(Date.UTC(2026, 11, 14, 9, 0, index)).toISOString();
}

function snapshotOf(blocks: readonly RawBlock[]) {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: AGENT_ID, serverTime: "2026-12-14T10:00:00.000Z", conversationSeq: 1,
    hasPreviousSessions: false, mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true,
    blocks: blocks.map((block, index) => ({ sessionId: SESSION_ID, timestamp: timestampAt(index), ...block })),
    olderCursor: null, hasMoreOlder: false,
  }));
  return store.getSnapshot();
}

function outputsFetch(outputs: Readonly<Record<string, string>>): typeof fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    for (const [outputId, content] of Object.entries(outputs)) {
      if (!path.endsWith(`/conversation/outputs/${outputId}`)) continue;
      const payload = {
        agentId: AGENT_ID, sessionId: SESSION_ID, outputId, content,
        byteOffset: 0, totalBytes: content.length, hasMore: false, nextCursor: null,
      };
      return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}

export interface ConversationRenderOptions {
  readonly locale?: Locale;
  /** outputId -> full text served by the "load full content" request. */
  readonly outputs?: Readonly<Record<string, string>>;
}

export type QuoteSpy = Mock<(quote: { readonly text: string; readonly fromCode: boolean }) => void>;

export function renderConversation(
  blocks: readonly RawBlock[],
  options: ConversationRenderOptions = {},
): RenderResult & { readonly onQuote: QuoteSpy } {
  const onQuote: QuoteSpy = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner", fetch: outputsFetch(options.outputs ?? {}),
  });
  const ignore = (): void => undefined;
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale={options.locale ?? "zh-CN"} apiBundle={apiBundle} agentId={AgentIdSchema.parse(AGENT_ID)}
        snapshot={snapshotOf(blocks)} forceScrollBottomNonce={0} onQuote={onQuote}
        onLoadOlder={ignore} onOpenSession={ignore} onOpenTerminalFallback={ignore}
        onUnauthorized={ignore} onVersionMismatch={ignore}
      />
    </QueryClientProvider>,
  );
  return { onQuote, ...utils };
}

export function replyElement(id: string): HTMLElement {
  return screen.getByTestId(`block-assistant-${id}`);
}

/** Renders one AI reply with the given text and returns its element. */
export function renderReply(text: string): HTMLElement {
  renderConversation([replyBlock("r-only", text)]);
  return replyElement("r-only");
}

/** Every element inside root (root included). */
export function elementsWithin(root: HTMLElement): readonly Element[] {
  return [root, ...Array.from(root.querySelectorAll("*"))];
}

/** Texts of bold elements inside root: a quick "this reply really went through Markdown formatting" probe. */
export function boldTexts(root: Element): readonly string[] {
  return Array.from(root.querySelectorAll("strong, b")).map((el) => el.textContent);
}
