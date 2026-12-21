import {
  AgentIdSchema,
  AlertSeveritySchema,
  QuestionIdSchema,
} from "@orca-board/contract";

export type AlertNavigationFocus = "waiting" | "new_reply" | "error";

export interface AlertNavigationTarget {
  readonly agentId: string;
  readonly focus: AlertNavigationFocus;
  readonly questionId: string | null;
}

function tryParseUrl(raw: string, base?: string): URL | null {
  try {
    return base === undefined ? new URL(raw) : new URL(raw, base);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      return null;
    }
    throw err;
  }
}

function isHttpProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:";
}

function parseOptionalQuestionId(rawQuestion: string | null): string | null {
  if (rawQuestion === null) {
    return null;
  }
  const parsed = QuestionIdSchema.safeParse(rawQuestion);
  return parsed.success ? parsed.data : null;
}

export function parseAlertNavigationUrl(
  rawUrl: string,
  origin: string,
): AlertNavigationTarget | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const originUrl = tryParseUrl(origin);
  if (originUrl === null || !isHttpProtocol(originUrl.protocol)) {
    return null;
  }
  const parsed = tryParseUrl(trimmed, originUrl.origin);
  if (
    parsed === null ||
    parsed.origin !== originUrl.origin ||
    parsed.protocol !== originUrl.protocol ||
    parsed.pathname !== "/"
  ) {
    return null;
  }
  const parsedAgent = AgentIdSchema.safeParse(parsed.searchParams.get("agent"));
  if (!parsedAgent.success) {
    return null;
  }
  const parsedFocus = AlertSeveritySchema.safeParse(
    parsed.searchParams.get("focus"),
  );
  if (!parsedFocus.success) {
    return null;
  }
  const questionId = parseOptionalQuestionId(
    parsed.searchParams.get("question"),
  );
  return {
    agentId: parsedAgent.data,
    focus: parsedFocus.data,
    questionId,
  };
}

export function buildAlertNavigationUrl(target: AlertNavigationTarget): string {
  const agentId = AgentIdSchema.parse(target.agentId);
  const focus = AlertSeveritySchema.parse(target.focus);
  const params = new URLSearchParams();
  params.set("agent", agentId);
  params.set("focus", focus);
  if (target.questionId !== null) {
    params.set("question", QuestionIdSchema.parse(target.questionId));
  }
  return `/?${params.toString()}`;
}
