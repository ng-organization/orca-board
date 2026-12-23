import type {
  AgentProvider,
  ConversationBlock,
  ConversationBlockId,
  ConversationSessionId,
  ConversationUnknownReason,
  MachineCode,
  OutputRefId,
  ReasoningEffort,
  SessionLocateMissReason,
  ToolCallStatus,
} from "@orca-board/contract";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";

export const CONSECUTIVE_UNREADABLE_FALLBACK_THRESHOLD = 5;

type UnrecognizedRecordCategory =
  | "top_level_type"
  | "attachment_type"
  | "queue_operation"
  | "agy_step_type";

export interface UnrecognizedRecordSignal {
  readonly category: UnrecognizedRecordCategory;
  readonly recordType: string;
  readonly subType?: string;
}

export interface LocatedSession {
  readonly provider: AgentProvider;
  readonly sessionId: ConversationSessionId;
  readonly filePath: string;
  readonly fullFilePath: string | null;
  readonly fileExists: boolean;
}

export type SessionLocateResult =
  | {
      readonly kind: "located";
      readonly session: LocatedSession;
      readonly foregroundAlive?: boolean;
      readonly reason?: SessionLocateMissReason;
    }
  | {
      readonly kind: "empty";
      readonly foregroundAlive?: boolean;
      readonly reason?: ConversationUnknownReason;
    }
  | { readonly kind: "unsupported"; readonly foregroundAlive?: boolean }
  | { readonly kind: "unreachable" }
  | {
      readonly kind: "temporarily_unavailable";
      readonly scope: "local" | "remote";
      readonly reason: string;
    };

export interface SessionLocateTarget {
  readonly provider: AgentProvider;
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly machineConnected: boolean;
  readonly rootPid: number | null;
  readonly foregroundPid: number | null;
  readonly cwd: string;
}

export type LocatedSessionMeta =
  | {
      readonly provider: "claude_code";
      readonly matchedPid: number;
      readonly startTimeTicks: number | null;
      readonly sessionFilePath: string;
      readonly fallbackCwd: string;
      readonly configDir?: string;
    }
  | {
      readonly provider: "agy";
      readonly matchedPid: number;
      readonly lockPath: string;
      readonly lockDir: string;
      readonly knownLockNames: ReadonlySet<string>;
    };

export interface SessionLocateWithMetaResult {
  readonly result: SessionLocateResult;
  readonly meta: LocatedSessionMeta | null;
}

export interface CachedSessionRecheckOptions {
  readonly checkPidAlive: boolean;
  readonly checkNewLocks: boolean;
}

export type CachedSessionRecheckResult =
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "located";
      readonly session: LocatedSession;
      readonly meta: LocatedSessionMeta;
      readonly foregroundAlive?: boolean;
    }
  | { readonly kind: "invalidated" };

export interface SessionLocatorPort {
  locate(target: SessionLocateTarget): Promise<SessionLocateResult>;
  locateWithMeta?(target: SessionLocateTarget): Promise<SessionLocateWithMetaResult>;
  recheckCached?(
    target: SessionLocateTarget,
    meta: LocatedSessionMeta,
    cachedSession: LocatedSession,
    options: CachedSessionRecheckOptions,
  ): Promise<CachedSessionRecheckResult>;
}

export type AgyFullField =
  | "content"
  | "thinking"
  | "tool_input"
  | "diff_before"
  | "diff_after";

export type OutputSourceRef =
  | {
      readonly kind: "inline";
      readonly sessionId: ConversationSessionId;
      readonly content: string;
    }
  | {
      readonly kind: "agy_full_line";
      readonly sessionId: ConversationSessionId;
      readonly fullFilePath: string;
      readonly stepIndex: number;
      readonly field: AgyFullField;
      readonly toolCallIndex?: number;
    }
  | {
      readonly kind: "claude_tool_result_file";
      readonly sessionId: ConversationSessionId;
      readonly filePath: string;
      readonly allowedRootDir: string;
    };

export interface ParseLineContext {
  readonly sessionId: ConversationSessionId;
  readonly byteOffset: number;
  readonly filePath: string;
  readonly fullFilePath: string | null;
  readonly homeDir?: string;
  readonly registerOutput: (ref: OutputSourceRef) => OutputRefId;
  readonly onUnrecognizedRecord?: (signal: UnrecognizedRecordSignal) => void;
}

export interface RawTelemetryUpdate {
  readonly modelId?: string | null;
  readonly effort?: ReasoningEffort | null;
  readonly hasEffortField?: boolean;
  readonly usedTokens?: number | null;
}

export type ParsedLineEffect =
  | {
      readonly kind: "append";
      readonly block: ConversationBlock;
      readonly rawOwnerText?: string;
      readonly isSlashCommand?: boolean;
    }
  | {
      readonly kind: "attach_loaded_skill";
      readonly skillName: string;
    }
  | {
      readonly kind: "update_tool";
      readonly toolCallId: string;
      readonly status: ToolCallStatus;
      readonly outputPreview: string | null;
      readonly outputTruncated: boolean;
      readonly outputTotalBytes: number | null;
      readonly outputId: OutputRefId | null;
    }
  | {
      readonly kind: "update_last_pending_tool";
      readonly status: ToolCallStatus;
      readonly outputPreview: string | null;
      readonly outputTruncated: boolean;
      readonly outputTotalBytes: number | null;
      readonly outputId: OutputRefId | null;
    }
  | {
      readonly kind: "queue_enqueue";
      readonly id: ConversationBlockId;
      readonly isHuman: true;
      readonly text: string;
      readonly rawOwnerText: string;
      readonly timestamp: string | null;
    }
  | {
      readonly kind: "queue_enqueue";
      readonly id: ConversationBlockId;
      readonly isHuman: false;
      readonly rawMatchText: string;
      readonly timestamp: string | null;
    }
  | {
      readonly kind: "queue_remove";
      readonly rawMatchText?: string;
      readonly isHumanMatch?: boolean;
    }
  | {
      readonly kind: "queue_dequeue";
      readonly rawMatchText?: string;
      readonly isHumanMatch?: boolean;
    }
  | { readonly kind: "queue_clear" }
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "telemetry"; readonly update: RawTelemetryUpdate }
  | { readonly kind: "unreadable" }
  | { readonly kind: "ignore" };

export interface ProviderConversationReader {
  readonly provider: AgentProvider;
  parseLine(line: string, ctx: ParseLineContext): readonly ParsedLineEffect[];
  resolveFullOutput?(
    ref: OutputSourceRef,
    reader: FileSliceReaderPort,
    homeDir?: string,
  ): Promise<string | null>;
}
