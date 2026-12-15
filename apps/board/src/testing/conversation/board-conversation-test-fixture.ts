import {
  ConversationEventSchema,
  Segment3BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { z } from "zod";
import type { StorageLike } from "../../pairing/shell/auth.ts";

export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

export function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

export class QueueStream<T> {
  private readonly items: T[] = [];
  private waiter: ((res: IteratorResult<T>) => void) | null = null;
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ done: false, value: item });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ done: true, value: undefined });
    }
  }

  toIterable(signal: AbortSignal): AsyncIterable<T> {
    signal.addEventListener("abort", () => {
      this.close();
    });
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const next = this.items.shift();
          if (next !== undefined) return Promise.resolve({ done: false, value: next });
          if (this.closed) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => {
            this.waiter = resolve;
          });
        },
      }),
    };
  }
}

export function makeSeg3BoardSnapshot(): Segment3BoardEvent {
  return Segment3BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "orca-board",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "claude-coder", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
            status: "new_reply", waitingKind: null, statusSince: "2026-12-07T10:05:00.000Z",
            activity: "Updated diff", turnSeq: 2,
          },
          {
            id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "agy-waiting", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "agy",
            status: "waiting", waitingKind: "approval", statusSince: "2026-12-07T10:02:00.000Z",
            activity: "Approve rm -rf tmp", turnSeq: 1,
          },
          {
            id: "m1:t3", terminalId: "m1:t3", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "claude-unreported", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
            status: "unreported", waitingKind: null, statusSince: "2026-12-07T10:03:00.000Z",
            activity: null, turnSeq: 0,
          },
        ],
        terminals: [
          {
            id: "m1:t9", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "dev-shell", parentTerminalId: null, roleLabel: null, groupLabel: null,
            title: "zsh ~/orca-board", command: "htop", startedAt: "2026-12-07T10:00:00.000Z",
          },
        ],
      },
    ],
  });
}

function jsonRes(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

export interface FakeSeg3State {
  sendAttempts: number;
  interruptCalls: number;
  markReadCalls: number;
  uploadedImages: number;
  failNextUploads?: number;
  sendPayloads?: unknown[];
}

function handleT1ConversationGet(url: URL): Promise<Response> {
  if (url.searchParams.get("sessionId") === "sess-old") {
    return jsonRes({
      agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 1,
      hasPreviousSessions: true, mode: "conversation", sessionId: "sess-old", isCurrentSession: false,
      blocks: [{
        id: "old-1", sessionId: "sess-old", timestamp: "2026-12-07T09:00:00.000Z",
        kind: "assistant_reply", text: "Previous session answer", isError: false, truncated: false, outputId: null,
      }],
      olderCursor: null, hasMoreOlder: false,
    });
  }
  if (url.searchParams.get("beforeCursor") === "cur1.page1payload.0123456789abcdef") {
    return jsonRes({
      agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 1,
      hasPreviousSessions: true, mode: "conversation", sessionId: "sess-cur", isCurrentSession: true,
      blocks: [{
        id: "b-older", sessionId: "sess-cur", timestamp: "2026-12-07T09:50:00.000Z",
        kind: "assistant_reply", text: "Earlier message loaded on scroll up", isError: false, truncated: false, outputId: null,
      }],
      olderCursor: null, hasMoreOlder: false,
    });
  }
  return jsonRes({
    agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 1,
    hasPreviousSessions: true, mode: "conversation", sessionId: "sess-cur", isCurrentSession: true,
    blocks: [
      { id: "b-think", sessionId: "sess-cur", timestamp: "2026-12-07T10:00:00.000Z", kind: "thinking", text: "Hidden chain of thought", truncated: false, outputId: null },
      {
        id: "b-tool", sessionId: "sess-cur", timestamp: "2026-12-07T10:01:00.000Z", kind: "tool_call",
        toolCallId: "tc-1", toolName: "Edit", status: "succeeded", summary: "Edit src/app.ts",
        inputPreview: '{"path":"src/app.ts"}', inputTruncated: false, inputOutputId: null,
        fileDiff: { path: "src/app.ts", before: "const v = 1;\n", after: "const v = 2;\n", truncated: false, outputId: null },
        outputPreview: "line 1 preview", outputTruncated: true, outputTotalBytes: 4096, outputId: "out:tool1",
      },
      { id: "b-reply", sessionId: "sess-cur", timestamp: "2026-12-07T10:02:00.000Z", kind: "assistant_reply", text: "All done!", isError: false, truncated: false, outputId: null },
    ],
    olderCursor: "cur1.page1payload.0123456789abcdef", hasMoreOlder: true,
  });
}

async function handleSeg3Post(
  req: Request,
  path: string,
  state: FakeSeg3State,
  convStream: QueueStream<ConversationEvent>,
): Promise<Response | null> {
  if (path === "/api/agents/m1:t1/read") {
    state.markReadCalls += 1;
    return jsonRes({ agentId: "m1:t1", readUpToTurn: 2, status: "idle", changed: true });
  }
  if (path === "/api/agents/m1:t1/images") {
    state.uploadedImages += 1;
    if ((state.failNextUploads ?? 0) > 0) {
      state.failNextUploads = (state.failNextUploads ?? 1) - 1;
      return jsonRes(
        {
          defined: true,
          status: 503,
          code: "TERMINAL_NOT_READY",
          message: "TERMINAL_NOT_READY",
          data: { params: { agentId: "m1:t1" }, retryable: true, aiHint: "retry_with_backoff" },
        },
        503,
      );
    }
    return jsonRes({ imageId: "img:1122334455667788", agentId: "m1:t1", mimeType: "image/png", sizeBytes: 4, expiresAt: "2026-12-07T11:00:00.000Z" });
  }
  if (path === "/api/agents/m1:t1/messages") {
    if (state.sendPayloads !== undefined) {
      state.sendPayloads.push(parseJson(await req.text(), z.unknown()));
    }
    state.sendAttempts += 1;
    if (state.sendAttempts === 1) {
      return jsonRes(
        {
          defined: true,
          status: 503,
          code: "TERMINAL_NOT_READY",
          message: "TERMINAL_NOT_READY",
          data: { params: { agentId: "m1:t1" }, retryable: true, aiHint: "retry_with_backoff" },
        },
        503,
      );
    }
    convStream.push(ConversationEventSchema.parse({
      kind: "conversation_blocks_appended", seq: 2, serverTime: "2026-12-07T10:11:00.000Z",
      agentId: "m1:t1", sessionId: "sess-cur",
      blocks: [{ id: "b-sent", sessionId: "sess-cur", timestamp: "2026-12-07T10:11:00.000Z", kind: "owner_message", text: "Ship it", imageCount: 1, truncated: false, outputId: null }],
    }));
    return jsonRes({ messageId: "msg:001122334455", agentId: "m1:t1", deliveryState: "delivered", sentAt: "2026-12-07T10:10:59.000Z", imageCount: 1 });
  }
  if (path === "/api/agents/m1:t1/interrupt") {
    state.interruptCalls += 1;
    return jsonRes({ agentId: "m1:t1", outcome: "interrupted", status: "idle", interruptedAt: "2026-12-07T10:12:00.000Z" });
  }
  return null;
}

export function createFakeSeg3Fetch(
  state: FakeSeg3State,
  convStream: QueueStream<ConversationEvent>,
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (req.method === "POST") {
      const postRes = await handleSeg3Post(req, path, state, convStream);
      if (postRes !== null) return postRes;
    }
    if (path === "/api/terminals/m1:t9/screen") {
      return jsonRes({
        terminalId: "m1:t9", serverTime: "2026-12-07T10:10:00.000Z", cols: 120, rows: 40,
        content: "PID USER COMMAND\n101 dev htop",
        incomplete: true, incompleteReason: "working",
      });
    }
    if (path === "/api/agents/m1:t1/conversation") return handleT1ConversationGet(url);
    if (path === "/api/agents/m1:t1/conversation/outputs/out:tool1") {
      return jsonRes({ agentId: "m1:t1", sessionId: "sess-cur", outputId: "out:tool1", content: "FULL_TRUNCATED_TOOL_OUTPUT_TEXT", byteOffset: 0, totalBytes: 31, hasMore: false, nextCursor: null });
    }
    if (path === "/api/agents/m1:t1/conversation/sessions") {
      return jsonRes({
        agentId: "m1:t1", serverTime: "2026-12-07T10:10:00.000Z", currentSessionId: "sess-cur",
        sessions: [
          { sessionId: "sess-old", order: 1, startedAt: "2026-12-07T08:00:00.000Z", lastActivityAt: "2026-12-07T09:00:00.000Z", title: "First session", isCurrent: false },
          { sessionId: "sess-cur", order: 2, startedAt: "2026-12-07T09:30:00.000Z", lastActivityAt: "2026-12-07T10:05:00.000Z", title: "Current session", isCurrent: true },
        ],
      });
    }
    if (path === "/api/agents/m1:t2/conversation" || path === "/api/agents/m1:t3/conversation") {
      return jsonRes({ agentId: path.includes("m1:t2") ? "m1:t2" : "m1:t3", serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 0, hasPreviousSessions: false, mode: "empty", sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false });
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
}
