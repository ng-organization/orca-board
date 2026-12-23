import {
  type ApprovalAnswerPayload,
  type ApprovalQuestionDetail,
  type AskUserAnswerEntry,
  type AskUserAnswerPayload,
  type AskUserQuestionDetail,
  type ClaudePermissionHookOutput,
  type PendingQuestion,
  type PermissionSuggestionPayload,
  type ProjectQuestionGroup,
  type QuestionId,
  type ResolvedQuestionAnswer,
  type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";

export type AnswerValidationResult =
  | {
      readonly ok: true;
      readonly resolved: ResolvedQuestionAnswer;
      readonly claudeHookOutput: ClaudePermissionHookOutput | undefined;
    }
  | { readonly ok: false; readonly reason: string };

function enforceSafePermissionDestination(
  suggestion: PermissionSuggestionPayload,
  isWorkerRole: boolean,
): PermissionSuggestionPayload {
  if (isWorkerRole) {
    return { ...suggestion, destination: "session" };
  }
  const dest = suggestion.destination;
  if (dest === "session" || dest === "localSettings") {
    return suggestion;
  }
  return { ...suggestion, destination: "localSettings" };
}

export function normalizeApprovalDetailForRole(
  detail: ApprovalQuestionDetail,
  isWorkerRole: boolean,
): ApprovalQuestionDetail {
  return {
    ...detail,
    suggestions: detail.suggestions.map((opt) => {
      const safePayload = enforceSafePermissionDestination(opt.payload, isWorkerRole);
      return {
        ...opt,
        destination: safePayload.destination ?? null,
        payload: safePayload,
      };
    }),
  };
}

function buildApprovalAnswer(
  detail: ApprovalQuestionDetail,
  payload: ApprovalAnswerPayload,
  isWorkerRole: boolean,
  answeredAt: string,
): AnswerValidationResult {
  const indexes = payload.selectedSuggestionIndexes ?? [];
  if (payload.decision === "deny" && indexes.length > 0) {
    return {
      ok: false,
      reason: "selectedSuggestionIndexes cannot be combined with deny",
    };
  }
  const seen = new Set<number>();
  const updatedPermissions: PermissionSuggestionPayload[] = [];
  for (const idx of indexes) {
    if (seen.has(idx)) continue;
    seen.add(idx);
    const matched = detail.suggestions.find((s) => s.index === idx);
    if (matched === undefined) {
      return {
        ok: false,
        reason: `unknown permission suggestion index ${String(idx)}`,
      };
    }
    updatedPermissions.push(
      enforceSafePermissionDestination(matched.payload, isWorkerRole),
    );
  }
  const resolved: ResolvedQuestionAnswer = {
    kind: "approval",
    decision: payload.decision,
    updatedPermissions,
    message: payload.message ?? null,
    answeredAt,
  };
  const claudeHookOutput: ClaudePermissionHookOutput =
    payload.decision === "allow"
      ? {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: {
              behavior: "allow",
              ...(updatedPermissions.length > 0 ? { updatedPermissions } : {}),
            },
          },
        }
      : {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: {
              behavior: "deny",
              ...(payload.message !== undefined
                ? { message: payload.message }
                : {}),
            },
          },
        };
  return { ok: true, resolved, claudeHookOutput };
}

function formatSingleAskAnswer(
  entry: AskUserAnswerEntry,
  multiSelect: boolean,
): string {
  if (entry.freeText !== undefined && entry.freeText.trim().length > 0) {
    if (multiSelect && entry.selectedLabels.length > 0) {
      return [...entry.selectedLabels, entry.freeText.trim()].join(", ");
    }
    return entry.freeText.trim();
  }
  return entry.selectedLabels.join(", ");
}

function collectValidatedAskAnswers(
  detail: AskUserQuestionDetail,
  payload: AskUserAnswerPayload,
):
  | {
      readonly ok: true;
      readonly orderedAnswers: AskUserAnswerEntry[];
      readonly answersMap: Record<string, string>;
    }
  | { readonly ok: false; readonly reason: string } {
  const byQuestion = new Map<string, AskUserAnswerEntry>();
  for (const entry of payload.answers) {
    if (byQuestion.has(entry.question)) return { ok: false, reason: "duplicate answer for same question" };
    byQuestion.set(entry.question, entry);
  }
  if (byQuestion.size !== detail.items.length) {
    return { ok: false, reason: "answers must cover every question in the batch" };
  }
  const answersMap: Record<string, string> = {};
  const orderedAnswers: AskUserAnswerEntry[] = [];
  for (const item of detail.items) {
    const entry = byQuestion.get(item.question);
    if (entry === undefined) return { ok: false, reason: "missing answer for batch question" };
    if (!item.multiSelect && entry.selectedLabels.length > 1) {
      return { ok: false, reason: "single-select question cannot accept multiple selections" };
    }
    if (!item.allowFreeText && entry.freeText !== undefined) {
      return { ok: false, reason: "freeText is disallowed for this question" };
    }
    orderedAnswers.push(entry);
    answersMap[item.question] = formatSingleAskAnswer(entry, item.multiSelect);
  }
  return { ok: true, orderedAnswers, answersMap };
}

function buildAskUserAnswer(
  detail: AskUserQuestionDetail,
  payload: AskUserAnswerPayload,
  rawClaudeQuestions: readonly Readonly<Record<string, unknown>>[] | undefined,
  answeredAt: string,
): AnswerValidationResult {
  const collected = collectValidatedAskAnswers(detail, payload);
  if (!collected.ok) return collected;
  const resolved: ResolvedQuestionAnswer = {
    kind: "ask_user",
    answers: collected.orderedAnswers,
    answersMap: collected.answersMap,
    answeredAt,
  };
  const questionsForHook =
    rawClaudeQuestions !== undefined && rawClaudeQuestions.length > 0
      ? rawClaudeQuestions.map((q) => ({ ...q }))
      : detail.items.map((item) => ({
          question: item.question,
          ...(item.header !== undefined ? { header: item.header } : {}),
          multiSelect: item.multiSelect,
          options: item.options,
        }));
  return {
    ok: true,
    resolved,
    claudeHookOutput: {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: { questions: questionsForHook, answers: collected.answersMap },
        },
      },
    },
  };
}

export function validateAndBuildQuestionAnswer(params: {
  readonly question: PendingQuestion;
  readonly payload: SubmitQuestionAnswerPayload;
  readonly rawClaudeQuestions?: readonly Readonly<Record<string, unknown>>[];
  readonly answeredAt: string;
}): AnswerValidationResult {
  const { question, payload, answeredAt } = params;
  if (question.kind === "approval" && payload.kind === "approval") {
    if (question.approval === undefined) {
      return { ok: false, reason: "approval detail missing" };
    }
    return buildApprovalAnswer(
      question.approval,
      payload,
      question.isWorkerRole,
      answeredAt,
    );
  }
  if (question.kind === "ask_user" && payload.kind === "ask_user") {
    if (question.askUser === undefined) {
      return { ok: false, reason: "ask_user detail missing" };
    }
    return buildAskUserAnswer(
      question.askUser,
      payload,
      params.rawClaudeQuestions,
      answeredAt,
    );
  }
  return {
    ok: false,
    reason: `answer kind ${payload.kind} does not match question kind ${question.kind}`,
  };
}

export function compareQuestionsOldestFirst(
  a: PendingQuestion,
  b: PendingQuestion,
): number {
  const diff = Date.parse(a.askedAt) - Date.parse(b.askedAt);
  if (diff !== 0) return diff;
  return a.questionNumber - b.questionNumber;
}

export function groupQuestionsByProject(
  questions: readonly PendingQuestion[],
): readonly ProjectQuestionGroup[] {
  const sorted = [...questions].sort(compareQuestionsOldestFirst);
  const byProject = new Map<
    string,
    {
      readonly projectId: PendingQuestion["projectId"];
      readonly projectName: string | null;
      readonly questions: PendingQuestion[];
    }
  >();
  for (const q of sorted) {
    const key = q.projectId ?? "__no_project__";
    const bucket = byProject.get(key);
    if (bucket !== undefined) {
      bucket.questions.push(q);
    } else {
      byProject.set(key, {
        projectId: q.projectId,
        projectName: q.projectName,
        questions: [q],
      });
    }
  }
  return [...byProject.values()]
    .map((group) => ({
      projectId: group.projectId,
      projectName: group.projectName,
      oldestAskedAt: group.questions[0]?.askedAt ?? new Date(0).toISOString(),
      questions: group.questions,
    }))
    .sort((a, b) => Date.parse(a.oldestAskedAt) - Date.parse(b.oldestAskedAt));
}

export function makeObservedQuestionId(
  prefix: "obs" | "login",
  seed: string,
  cardDigest?: string,
): QuestionId {
  const cleaned = seed.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, cardDigest === undefined ? 48 : 32);
  const padded = cleaned.length >= 4 ? cleaned : `${cleaned}_item`;
  return `q:${prefix}_${padded}${cardDigest === undefined ? "" : `_${cardDigest}`}`;
}
