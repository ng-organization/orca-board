interface EventSource {
  readonly program: "claude" | "agy";
  readonly turnId: string | null;
  readonly fromSubagent: boolean;
  readonly cwd: string;
}

export interface ToolCallEvent extends EventSource {
  readonly kind: "tool_call";
  readonly action: "change" | "read" | "command" | "other";
  readonly toolName: string;
  readonly command: string | null;
  readonly paths: readonly string[];
}

interface TurnStartedEvent extends EventSource {
  readonly kind: "turn_started";
}

export interface TurnEndedEvent extends EventSource {
  readonly kind: "turn_ended";
  readonly lastReply: string | null;
  readonly ending: "finished" | "interrupted" | "failed";
}

/** What a program is about to do or has just said, in the one form every program's hook is translated into. */
export type GuardEvent = ToolCallEvent | TurnStartedEvent | TurnEndedEvent;
