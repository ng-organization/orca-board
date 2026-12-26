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
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import type { ConversationStore } from "../session/conversation-store.ts";

const RETRY_BACKOFF_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;
const MAX_RETRY_DURATION_MS = 5 * 60_000;

export interface PendingRetryMessageInput {
  readonly messageId: OutboundMessageId;
  readonly agentId: AgentId;
  readonly expectedStatus: SendableAgentStatus;
  readonly text: string;
  readonly imageIds: readonly ImageAttachmentId[];
  readonly startedAtMs?: number | undefined;
  readonly sentAtMs?: number | undefined;
  readonly baselineOwnerBlockIds?: readonly string[] | undefined;
  readonly sameContentAhead?: number | undefined;
  readonly instanceKey?: string | undefined;
}

interface ActiveRetryTask {
  readonly input: PendingRetryMessageInput;
  readonly startedAtMs: number;
  attemptIndex: number;
  readyAfterWait: boolean;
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

/** Where a retry reports its progress. */
export type RetryMessageSink = Pick<
  ConversationStore,
  | "addRetryingOutboundMessage" | "removeRetryingOutboundMessage" | "markRetryingOutboundMessageFailed"
  | "markAllRetryingOutboundMessagesFailed" | "resolveRetryingOutboundMessage" | "setError"
>;

export interface RetryControllerDeps {
  readonly agentId: AgentId;
  readonly apiBundle: BoardApiClientBundle;
  readonly store: RetryMessageSink;
  readonly getAgent: () => AgentSummary | null;
  readonly isRosterFresh?: () => boolean;
  readonly onAgentReplaced?: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly now?: () => number;
  readonly maxRetryDurationMs?: number;
}

export class OutboundSendRetryController {
  private readonly tasks = new Map<OutboundMessageId, ActiveRetryTask>();
  private readonly now: () => number;
  private readonly maxRetryDurationMs: number;
  private deps: RetryControllerDeps;
  private disposed = false;

  constructor(deps: RetryControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.maxRetryDurationMs = deps.maxRetryDurationMs ?? MAX_RETRY_DURATION_MS;
  }

  enqueue(input: PendingRetryMessageInput): void {
    if (this.disposed || input.agentId !== this.deps.agentId || this.tasks.has(input.messageId)) return;
    const task: ActiveRetryTask = {
      input, startedAtMs: input.startedAtMs ?? this.now(), attemptIndex: 0,
      readyAfterWait: false, cancelled: false, timer: null, controller: null,
    };
    this.tasks.set(input.messageId, task);
    this.deps.store.addRetryingOutboundMessage({
      messageId: input.messageId, text: input.text, imageCount: input.imageIds.length, status: "retrying",
    });
    if (this.isTaskActive(task)) this.scheduleAttempt(task, 0);
  }

  getStartedAtMs(messageId: OutboundMessageId): number | null {
    return this.tasks.get(messageId)?.startedAtMs ?? null;
  }

  cancel(messageId: OutboundMessageId): void {
    const task = this.tasks.get(messageId);
    if (task !== undefined) {
      stopRetryTask(task);
      this.tasks.delete(messageId);
    }
    this.deps.store.removeRetryingOutboundMessage(messageId);
    this.pumpHead();
  }

  /** Resumes the head task if it was parked waiting for a fresh post-reconnect roster. */
  pumpIfReady(): void {
    this.pumpHead();
  }

  dispose(): void {
    this.disposed = true;
    this.stopAllTasks();
  }

  private headTask(): ActiveRetryTask | undefined {
    return this.tasks.values().next().value;
  }

  private stopAllTasks(): void {
    for (const task of this.tasks.values()) stopRetryTask(task);
    this.tasks.clear();
  }

  private isTaskActive(task: ActiveRetryTask): boolean {
    return !this.disposed && !task.cancelled && this.tasks.get(task.input.messageId) === task;
  }

  private expireTask(task: ActiveRetryTask): void {
    this.tasks.delete(task.input.messageId);
    this.deps.store.markRetryingOutboundMessageFailed(task.input.messageId, "RETRY_EXPIRED");
  }

  private pumpHead(): void {
    while (!this.disposed) {
      const head = this.headTask();
      if (head === undefined || head.timer !== null || head.controller !== null) return;
      if (!head.readyAfterWait) {
        this.scheduleAttempt(head, head.attemptIndex);
        return;
      }
      if (this.now() - head.startedAtMs > this.maxRetryDurationMs) {
        this.expireTask(head);
        continue;
      }
      this.startAttempt(head, head.attemptIndex);
      return;
    }
  }

  private startAttempt(task: ActiveRetryTask, attemptIndex: number): void {
    this.runAttempt(task, attemptIndex).catch((err: unknown) => {
      if (this.isTaskActive(task)) {
        this.handleAttemptFailure(task, attemptIndex, classifyApiError(err));
      }
    });
  }

  private scheduleAttempt(task: ActiveRetryTask, attemptIndex: number): void {
    if (!this.isTaskActive(task) || task.timer !== null) return;
    const delayMs = backoffDelayMs(attemptIndex);
    if (this.now() - task.startedAtMs + delayMs > this.maxRetryDurationMs) {
      this.expireTask(task);
      this.pumpHead();
      return;
    }
    task.attemptIndex = attemptIndex;
    task.readyAfterWait = false;
    task.timer = setTimeout(() => {
      task.timer = null;
      if (!this.isTaskActive(task)) return;
      if (this.headTask() !== task) {
        task.readyAfterWait = true;
        return;
      }
      this.startAttempt(task, attemptIndex);
    }, delayMs);
  }

  private async runAttempt(task: ActiveRetryTask, attemptIndex: number): Promise<void> {
    if (!this.isTaskActive(task) || this.headTask() !== task) return;
    if (task.input.instanceKey !== undefined && this.deps.isRosterFresh !== undefined && !this.deps.isRosterFresh()) {
      task.readyAfterWait = true;
      return;
    }
    const currentAgent = this.deps.getAgent();
    if (task.input.instanceKey !== undefined && currentAgent?.instanceKey !== undefined && task.input.instanceKey !== currentAgent.instanceKey) {
      this.deps.onAgentReplaced?.();
      return;
    }
    task.readyAfterWait = false;
    const controller = new AbortController();
    task.controller = controller;
    const expectedStatus = resolveRetryExpectedStatus(currentAgent, task.input);
    const res = await sendAttemptSafe(this.deps.apiBundle, task.input, expectedStatus, controller.signal);
    task.controller = null;
    if (!this.isTaskActive(task)) return;
    if (res.ok) {
      this.tasks.delete(task.input.messageId);
      this.deps.store.resolveRetryingOutboundMessage(task.input.messageId, res.output, task.input.text);
      this.pumpHead();
      return;
    }
    if (res.aborted) return;
    this.handleAttemptFailure(task, attemptIndex, res.code);
  }

  private handleAttemptFailure(task: ActiveRetryTask, attemptIndex: number, code: BoardApiErrorCode): void {
    if (code === "UNAUTHORIZED" || code === "CONTRACT_VERSION_MISMATCH") {
      this.stopAllTasks();
      this.deps.store.markAllRetryingOutboundMessagesFailed(code);
      if (code === "UNAUTHORIZED") this.deps.onUnauthorized();
      else this.deps.onVersionMismatch();
    } else if (isRetryableSendError(code)) {
      this.scheduleAttempt(task, attemptIndex + 1);
    } else {
      this.tasks.delete(task.input.messageId);
      this.deps.store.markRetryingOutboundMessageFailed(task.input.messageId, code);
      this.deps.store.setError(code);
      this.pumpHead();
    }
  }
}
