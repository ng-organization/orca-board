import type { AiHintCode, ErrorCode, ErrorParams } from "@orca-board/contract";
import { buildCliFailure, type CliDetailKey, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { ASKPASS_I18N_KEYS as TEXTS } from "./askpass-i18n-keys.ts";

interface FailureShape {
  readonly text: CliDetailKey;
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly aiHint: AiHintCode;
  /** Machine-readable `params.reason`; defaults to the kind itself. */
  readonly reason?: string;
}

const USAGE = { code: "INVALID_INPUT", retryable: false, aiHint: "fix_input" } as const;
const NOT_APPROVED = { code: "FORBIDDEN", retryable: true, aiHint: "request_owner_action" } as const;
const UNAVAILABLE = {
  code: "BACKEND_UNAVAILABLE", retryable: true, aiHint: "retry_with_backoff", reason: "backend_unavailable",
} as const;
const REFUSED = { code: "FORBIDDEN", retryable: false, aiHint: "report_internal_error" } as const;
const INTERNAL = { code: "INTERNAL_ERROR", retryable: false, aiHint: "report_internal_error" } as const;

const FAILURE_SHAPES = {
  missing_reason: { ...USAGE, text: TEXTS.ASKPASS_MISSING_REASON },
  reason_too_long: { ...USAGE, text: TEXTS.ASKPASS_REASON_TOO_LONG },
  missing_command: { ...USAGE, text: TEXTS.ASKPASS_MISSING_COMMAND },
  unknown_option: { ...USAGE, text: TEXTS.ASKPASS_UNKNOWN_OPTION },
  unsupported_program: { ...USAGE, text: TEXTS.ASKPASS_UNSUPPORTED_PROGRAM },
  unsupported_usage: { ...USAGE, text: TEXTS.ASKPASS_UNSUPPORTED_USAGE },
  command_too_long: { ...USAGE, text: TEXTS.ASKPASS_COMMAND_TOO_LONG },
  rejected: { ...NOT_APPROVED, retryable: false, text: TEXTS.ASKPASS_REJECTED },
  expired: { ...NOT_APPROVED, text: TEXTS.ASKPASS_EXPIRED },
  cancelled: { ...NOT_APPROVED, text: TEXTS.ASKPASS_CANCELLED },
  not_running: { ...UNAVAILABLE, text: TEXTS.ASKPASS_NOT_RUNNING },
  connection_lost: { ...UNAVAILABLE, text: TEXTS.ASKPASS_CONNECTION_LOST },
  backend_refused: { ...UNAVAILABLE, reason: "backend_refused", text: TEXTS.ASKPASS_BACKEND_REFUSED },
  socket_insecure: { ...REFUSED, text: TEXTS.ASKPASS_SOCKET_INSECURE },
  launch_failed: { ...INTERNAL, text: TEXTS.ASKPASS_LAUNCH_FAILED },
  stdout_is_terminal: { ...REFUSED, text: TEXTS.ASKPASS_STDOUT_IS_TERMINAL },
  session_missing: { ...REFUSED, text: TEXTS.ASKPASS_SESSION_MISSING },
  unsupported_prompt: { ...REFUSED, text: TEXTS.ASKPASS_UNSUPPORTED_PROMPT },
  output_closed: { ...INTERNAL, text: TEXTS.ASKPASS_OUTPUT_CLOSED },
} as const satisfies Readonly<Record<string, FailureShape>>;

export type AskpassFailureKind = keyof typeof FAILURE_SHAPES;

export function isAskpassFailureKind(value: string): value is AskpassFailureKind {
  return Object.hasOwn(FAILURE_SHAPES, value);
}

/** Thrown inside the askpass commands and turned into a CLI failure at their boundary. */
export class AskpassError extends Error {
  readonly kind: AskpassFailureKind;
  readonly params: ErrorParams;

  constructor(kind: AskpassFailureKind, params: ErrorParams = {}) {
    super(kind);
    this.name = "AskpassError";
    this.kind = kind;
    this.params = params;
  }
}

export type AskpassCommandResult =
  | { readonly ok: true; readonly exitCode: number }
  | { readonly ok: false; readonly failure: CliFailure };

export function buildAskpassFailure(error: AskpassError, translator?: CliTranslator): AskpassCommandResult {
  const shape: FailureShape = FAILURE_SHAPES[error.kind];
  return {
    ok: false,
    failure: buildCliFailure({
      code: shape.code,
      params: { ...error.params, reason: shape.reason ?? error.kind },
      retryable: shape.retryable,
      aiHint: shape.aiHint,
      detailKey: shape.text,
      ...(translator !== undefined ? { translator } : {}),
    }),
  };
}
