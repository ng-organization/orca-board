import { z } from "zod";
import {
  AgentIdSchema,
  IsoTimestampSchema,
  MachineCodeSchema,
  ProjectIdSchema,
  TerminalIdSchema,
} from "../shared/identifiers.ts";
import {
  ClientRequestIdSchema,
  DEFAULT_QUESTION_WAIT_SECONDS,
  LaunchTerminalNameSchema,
  LaunchableProviderSchema,
  MAX_LAUNCH_ARGS,
  MAX_OBSERVED_SCREEN_CHARS,
  MAX_QUESTION_WAIT_SECONDS,
  QuestionCancelReasonSchema,
  QuestionIdSchema,
  QuestionKindSchema,
  QuestionSourceSchema,
  RegisterableQuestionKindSchema,
} from "./question-identifiers.ts";
import {
  ApprovalQuestionDetailSchema,
  AskUserQuestionDetailSchema,
  ClaudePermissionHookOutputSchema,
  LoginQuestionDetailSchema,
  ResolvedQuestionAnswerSchema,
  SubmitQuestionAnswerPayloadSchema,
} from "./question-types.ts";
import { AgentProviderSchema } from "../shared/vocabulary.ts";

function validatePendingQuestionSourceRules(
  q: {
    readonly kind: string;
    readonly source: string;
    readonly answerableOnBoard: boolean;
    readonly agentId: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (q.kind === "login" && q.answerableOnBoard) {
    ctx.addIssue({
      code: "custom",
      path: ["answerableOnBoard"],
      message: "login questions must always have answerableOnBoard=false",
    });
  }
  if (q.source !== "observed" && !q.answerableOnBoard) {
    ctx.addIssue({
      code: "custom",
      path: ["answerableOnBoard"],
      message: "hook and cli questions must have answerableOnBoard=true",
    });
  }
  if (q.source === "observed" && q.answerableOnBoard && q.agentId === null) {
    ctx.addIssue({
      code: "custom",
      path: ["agentId"],
      message: "answerable observed questions must bind to an agentId",
    });
  }
}

function validatePendingQuestionKindPayload(
  q: {
    readonly kind: string;
    readonly source: string;
    readonly answerableOnBoard: boolean;
    readonly approval?: unknown;
    readonly askUser?: { readonly items: readonly { readonly options: readonly unknown[] }[] } | undefined;
    readonly login?: unknown;
    readonly observedFallbackScreen?: string | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (q.kind === "approval" && q.approval === undefined) {
    ctx.addIssue({ code: "custom", path: ["approval"], message: "approval detail is required when kind=approval" });
  }
  if (q.kind === "ask_user") {
    if (q.askUser === undefined) {
      ctx.addIssue({ code: "custom", path: ["askUser"], message: "askUser detail is required when kind=ask_user" });
    } else if (
      q.source === "observed" &&
      q.answerableOnBoard &&
      q.askUser.items.some((item) => item.options.length === 0)
    ) {
      ctx.addIssue({ code: "custom", path: ["askUser"], message: "answerable observed ask_user items must have selectable options" });
    }
  }
  if (q.kind === "login") {
    if (q.login === undefined) {
      ctx.addIssue({ code: "custom", path: ["login"], message: "login detail is required when kind=login" });
    }
    if (q.observedFallbackScreen !== undefined && q.observedFallbackScreen !== null) {
      ctx.addIssue({ code: "custom", path: ["observedFallbackScreen"], message: "login alerts must never attach terminal screens or login URLs" });
    }
  }
}

export const PendingQuestionSchema = z
  .strictObject({
    id: QuestionIdSchema,
    questionNumber: z.number().int().min(1),
    source: QuestionSourceSchema,
    answerableOnBoard: z.boolean(),
    kind: QuestionKindSchema,
    agentId: AgentIdSchema.nullable(),
    agentName: z.string().min(1).max(120).nullable(),
    /** Set when the agent has no typed name, tab name or non-address terminal name: the front end joins it with `provider` via the dictionary. */
    agentDefaultFolderName: z.string().min(1).max(120).nullable().optional(),
    provider: AgentProviderSchema.nullable(),
    machineCode: MachineCodeSchema,
    machineLabel: z.string().min(1).max(120).nullable(),
    projectId: ProjectIdSchema.nullable(),
    projectName: z.string().min(1).max(200).nullable(),
    isWorkerRole: z.boolean(),
    askedAt: IsoTimestampSchema,
    approval: ApprovalQuestionDetailSchema.optional(),
    askUser: AskUserQuestionDetailSchema.optional(),
    login: LoginQuestionDetailSchema.optional(),
    observedFallbackScreen: z
      .string()
      .min(1)
      .max(MAX_OBSERVED_SCREEN_CHARS)
      .nullable()
      .optional(),
  })
  .superRefine((q, ctx) => {
    validatePendingQuestionSourceRules(q, ctx);
    validatePendingQuestionKindPayload(q, ctx);
  });
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>;

export const ProjectQuestionGroupSchema = z.strictObject({
  projectId: ProjectIdSchema.nullable(),
  projectName: z.string().min(1).max(200).nullable(),
  oldestAskedAt: IsoTimestampSchema,
  questions: z.array(PendingQuestionSchema).min(1),
});
export type ProjectQuestionGroup = z.infer<typeof ProjectQuestionGroupSchema>;

export const ListQuestionsOutputSchema = z.strictObject({
  serverTime: IsoTimestampSchema,
  totalCount: z.number().int().nonnegative(),
  questions: z.array(PendingQuestionSchema),
  groups: z.array(ProjectQuestionGroupSchema),
});
export type ListQuestionsOutput = z.infer<typeof ListQuestionsOutputSchema>;

export const RegisterQuestionInputSchema = z
  .strictObject({
    source: z.enum(["hook", "cli"]).default("cli"),
    kind: RegisterableQuestionKindSchema,
    agentId: AgentIdSchema.optional(),
    projectId: ProjectIdSchema.optional(),
    clientRequestId: ClientRequestIdSchema.optional(),
    isWorkerRole: z.boolean().optional(),
    approval: ApprovalQuestionDetailSchema.optional(),
    askUser: AskUserQuestionDetailSchema.optional(),
    rawClaudeQuestions: z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .max(10)
      .optional(),
  })
  .superRefine((input, ctx) => {
    if (input.kind === "approval" && input.approval === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["approval"],
        message: "approval detail is required when registering an approval request",
      });
    }
    if (input.kind === "ask_user" && input.askUser === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["askUser"],
        message: "askUser detail is required when registering an ask_user question",
      });
    }
  });
export type RegisterQuestionInput = z.infer<typeof RegisterQuestionInputSchema>;

export const RegisterQuestionOutputSchema = z.strictObject({
  question: PendingQuestionSchema,
  deduplicated: z.boolean(),
});
export type RegisterQuestionOutput = z.infer<
  typeof RegisterQuestionOutputSchema
>;

export const WaitQuestionInputSchema = z.strictObject({
  questionId: QuestionIdSchema,
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUESTION_WAIT_SECONDS)
    .default(DEFAULT_QUESTION_WAIT_SECONDS),
});
export type WaitQuestionInput = z.infer<typeof WaitQuestionInputSchema>;

export const WaitQuestionOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("pending"),
    questionId: QuestionIdSchema,
    serverTime: IsoTimestampSchema,
  }),
  z.strictObject({
    status: z.literal("answered"),
    questionId: QuestionIdSchema,
    serverTime: IsoTimestampSchema,
    answer: ResolvedQuestionAnswerSchema,
    claudeHookOutput: ClaudePermissionHookOutputSchema.optional(),
  }),
  z.strictObject({
    status: z.literal("cancelled"),
    questionId: QuestionIdSchema,
    serverTime: IsoTimestampSchema,
    reason: QuestionCancelReasonSchema,
  }),
]);
export type WaitQuestionOutput = z.infer<typeof WaitQuestionOutputSchema>;

export const CancelQuestionInputSchema = z.strictObject({
  questionId: QuestionIdSchema,
  reason: z
    .enum(["hook_terminated", "caller_cancelled"])
    .default("caller_cancelled"),
});
export type CancelQuestionInput = z.infer<typeof CancelQuestionInputSchema>;

export const CancelQuestionOutputSchema = z.strictObject({
  questionId: QuestionIdSchema,
  cancelled: z.boolean(),
  status: z.enum(["cancelled", "answered"]),
});
export type CancelQuestionOutput = z.infer<typeof CancelQuestionOutputSchema>;

export const AnswerQuestionInputSchema = z.strictObject({
  questionId: QuestionIdSchema,
  answer: SubmitQuestionAnswerPayloadSchema,
});
export type AnswerQuestionInput = z.infer<typeof AnswerQuestionInputSchema>;

export const AnswerQuestionOutputSchema = z.strictObject({
  questionId: QuestionIdSchema,
  serverTime: IsoTimestampSchema,
  answer: ResolvedQuestionAnswerSchema,
});
export type AnswerQuestionOutput = z.infer<typeof AnswerQuestionOutputSchema>;

export const LaunchAgentInputSchema = z.strictObject({
  provider: LaunchableProviderSchema,
  args: z.array(z.string().max(4096)).max(MAX_LAUNCH_ARGS).default([]),
  cwd: z.string().min(1).max(2048).optional(),
  machine: z.string().min(1).max(120).optional(),
  name: LaunchTerminalNameSchema.optional(),
  isWorkerRole: z.boolean().default(false),
  hookBackendUrl: z.url().max(512).optional(),
});
export type LaunchAgentInput = z.infer<typeof LaunchAgentInputSchema>;

export const LaunchAgentOutputSchema = z.strictObject({
  agentId: AgentIdSchema,
  terminalId: TerminalIdSchema,
  machineCode: MachineCodeSchema,
  hcAddress: z.string().min(1).max(200),
  provider: LaunchableProviderSchema,
  hookInstalled: z.boolean(),
  credentialExpiresAt: IsoTimestampSchema.nullable(),
});
export type LaunchAgentOutput = z.infer<typeof LaunchAgentOutputSchema>;
