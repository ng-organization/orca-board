import {
  OutboundMessageIdSchema,
  isAgentStatusSendable,
  type AgentId,
  type AgentSummary,
  type ImageAttachmentId,
  type OutboundMessageId,
  type SendAgentMessageOutput,
  type SendableAgentStatus,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import type { ConversationStore } from "./conversation-store.ts";

const RETRY_BACKOFF_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;

export interface PendingRetryMessageInput {
  readonly messageId: OutboundMessageId;
  readonly agentId: AgentId;
  readonly expectedStatus: SendableAgentStatus;
  readonly text: string;
  readonly imageIds: readonly ImageAttachmentId[];
}

interface ActiveRetryTask {
  readonly input: PendingRetryMessageInput;
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  controller: AbortController | null;
}

type SendAttemptResult =
  | { readonly ok: true; readonly output: SendAgentMessageOutput }
  | { readonly ok: false; readonly aborted: true }
  | { readonly ok: false; readonly aborted: false; readonly code: BoardApiErrorCode };

export function generateOutboundMessageId(): OutboundMessageId {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return OutboundMessageIdSchema.parse(`msg:${hex}`);
}

export function isRetryableSendError(code: BoardApiErrorCode): boolean {
  return (
    code === "TERMINAL_NOT_READY" ||
    code === "MACHINE_UNREACHABLE" ||
    code === "BACKEND_UNAVAILABLE" ||
    code === "MACHINE_BUSY_TIMEOUT" ||
    code === "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE" ||
    code === "NETWORK_ERROR" ||
    code === "RATE_LIMITED"
  );
}

function backoffDelayMs(attemptIndex: number): number {
  const idx = Math.min(attemptIndex, RETRY_BACKOFF_DELAYS_MS.length - 1);
  return RETRY_BACKOFF_DELAYS_MS[idx] ?? 4_000;
}

function resolveRetryExpectedStatus(
  agent: AgentSummary | null,
  input: PendingRetryMessageInput,
): SendableAgentStatus {
  if (agent !== null && agent.id === input.agentId && isAgentStatusSendable(agent.status)) {
    return agent.status;
  }
  return input.expectedStatus;
}

function stopRetryTask(task: ActiveRetryTask): void {
  task.cancelled = true;
  if (task.timer !== null) {
    clearTimeout(task.timer);
    task.timer = null;
  }
  task.controller?.abort();
  task.controller = null;
}

async function sendAttemptSafe(
  apiBundle: BoardApiClientBundle,
  input: PendingRetryMessageInput,
  expectedStatus: SendableAgentStatus,
  signal: AbortSignal,
): Promise<SendAttemptResult> {
  try {
    const output = await apiBundle.client.agents.sendMessage(
      {
        agentId: input.agentId,
        expectedStatus,
        text: input.text,
        messageId: input.messageId,
        ...(input.imageIds.length > 0 ? { imageIds: [...input.imageIds] } : {}),
      },
      { signal },
    );
    return { ok: true, output };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true };
    return { ok: false, aborted: false, code: classifyApiError(err) };
  }
}

interface RetryControllerDeps {
  readonly apiBundle: BoardApiClientBundle;
  readonly store: ConversationStore;
  readonly getAgent: () => AgentSummary | null;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

class OutboundSendRetryController {
  private readonly tasks = new Map<OutboundMessageId, ActiveRetryTask>();
  private deps: RetryControllerDeps;

  constructor(deps: RetryControllerDeps) {
    this.deps = deps;
  }

  updateDeps(deps: RetryControllerDeps): void {
    this.deps = deps;
  }

  enqueue(input: PendingRetryMessageInput): void {
    if (this.tasks.has(input.messageId)) return;
    this.deps.store.addRetryingOutboundMessage({
      messageId: input.messageId, text: input.text, imageCount: input.imageIds.length,
    });
    const task: ActiveRetryTask = { input, cancelled: false, timer: null, controller: null };
    this.tasks.set(input.messageId, task);
    this.scheduleAttempt(task, 0);
  }

  cancel(messageId: OutboundMessageId): void {
    const task = this.tasks.get(messageId);
    if (task !== undefined) {
      stopRetryTask(task);
      this.tasks.delete(messageId);
    }
    this.deps.store.removeRetryingOutboundMessage(messageId);
  }

  cancelAll(): void {
    for (const task of this.tasks.values()) stopRetryTask(task);
    this.tasks.clear();
  }

  private isTaskActive(task: ActiveRetryTask): boolean {
    return !task.cancelled && this.tasks.get(task.input.messageId) === task;
  }

  private scheduleAttempt(task: ActiveRetryTask, attemptIndex: number): void {
    if (!this.isTaskActive(task)) return;
    task.timer = setTimeout(() => {
      task.timer = null;
      this.runAttempt(task, attemptIndex).catch((err: unknown) => {
        if (this.isTaskActive(task)) {
          this.handleAttemptFailure(task, attemptIndex, classifyApiError(err));
        }
      });
    }, backoffDelayMs(attemptIndex));
  }

  private async runAttempt(task: ActiveRetryTask, attemptIndex: number): Promise<void> {
    if (!this.isTaskActive(task)) return;
    const controller = new AbortController();
    task.controller = controller;
    const expectedStatus = resolveRetryExpectedStatus(this.deps.getAgent(), task.input);
    const res = await sendAttemptSafe(this.deps.apiBundle, task.input, expectedStatus, controller.signal);
    if (!this.isTaskActive(task)) return;
    if (res.ok) {
      this.tasks.delete(task.input.messageId);
      this.deps.store.resolveRetryingOutboundMessage(task.input.messageId, res.output, task.input.text);
      return;
    }
    if (res.aborted) return;
    this.handleAttemptFailure(task, attemptIndex, res.code);
  }

  private handleAttemptFailure(task: ActiveRetryTask, attemptIndex: number, code: BoardApiErrorCode): void {
    if (code === "UNAUTHORIZED") {
      this.cancelAll();
      this.deps.onUnauthorized();
    } else if (code === "CONTRACT_VERSION_MISMATCH") {
      this.cancelAll();
      this.deps.onVersionMismatch();
    } else if (isRetryableSendError(code)) {
      this.scheduleAttempt(task, attemptIndex + 1);
    } else {
      this.tasks.delete(task.input.messageId);
      this.deps.store.removeRetryingOutboundMessage(task.input.messageId);
      this.deps.store.setError(code);
    }
  }
}

export function useOutboundSendRetry(params: {
  readonly agentId: AgentId;
  readonly agent: AgentSummary | null;
  readonly apiBundle: BoardApiClientBundle;
  readonly store: ConversationStore;
  readonly authRef: RefObject<{ readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void }>;
}): {
  readonly enqueueRetryingMessage: (input: PendingRetryMessageInput) => void;
  readonly cancelRetryingMessage: (messageId: OutboundMessageId) => void;
} {
  const { agentId, agent, apiBundle, store, authRef } = params;
  const agentRef = useRef<AgentSummary | null>(agent);
  const controllerRef = useRef<OutboundSendRetryController | null>(null);
  controllerRef.current ??= new OutboundSendRetryController({
    apiBundle, store, getAgent: () => agentRef.current,
    onUnauthorized: () => { authRef.current.onUnauthorized(); },
    onVersionMismatch: () => { authRef.current.onVersionMismatch(); },
  });

  useEffect(() => {
    agentRef.current = agent;
    controllerRef.current?.updateDeps({
      apiBundle, store, getAgent: () => agentRef.current,
      onUnauthorized: () => { authRef.current.onUnauthorized(); },
      onVersionMismatch: () => { authRef.current.onVersionMismatch(); },
    });
  }, [agent, apiBundle, authRef, store]);

  useEffect(() => () => {
    controllerRef.current?.cancelAll();
  }, [agentId]);

  const enqueueRetryingMessage = useCallback((input: PendingRetryMessageInput): void => {
    controllerRef.current?.enqueue(input);
  }, []);
  const cancelRetryingMessage = useCallback((messageId: OutboundMessageId): void => {
    controllerRef.current?.cancel(messageId);
  }, []);
  return { enqueueRetryingMessage, cancelRetryingMessage };
}
