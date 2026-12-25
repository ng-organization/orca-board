import { z } from "zod";
import { hasUnscrubbedHomePath } from "../shared/session-identifiers.ts";
import {
  MAX_ASK_USER_ITEMS,
  MAX_ASK_USER_OPTIONS,
  MAX_PERMISSION_SUGGESTIONS,
  PermissionRuleBehaviorSchema,
  PermissionSuggestionDestinationSchema,
} from "./question-identifiers.ts";

const URL_SCHEME_PATTERN = /\b[a-z][a-z0-9+.-]{1,15}:\/\//iu;
const SAFE_PERMISSION_DESTINATIONS: ReadonlySet<string> = new Set([
  "session",
  "localSettings",
]);

function isSafeUpdatedPermission(
  suggestion: { readonly destination?: string | undefined },
): boolean {
  return (
    suggestion.destination === undefined ||
    SAFE_PERMISSION_DESTINATIONS.has(suggestion.destination)
  );
}

export const PermissionRuleEntrySchema = z.strictObject({
  toolName: z.string().min(1).max(120),
  ruleContent: z.string().min(1).max(2000).optional(),
});
export type PermissionRuleEntry = z.infer<typeof PermissionRuleEntrySchema>;

const AddRulesSuggestionSchema = z.strictObject({
  type: z.enum(["addRules", "replaceRules", "removeRules"]),
  rules: z.array(PermissionRuleEntrySchema).min(1).max(20),
  behavior: PermissionRuleBehaviorSchema.optional(),
  destination: PermissionSuggestionDestinationSchema.optional(),
});

const SetModeSuggestionSchema = z.strictObject({
  type: z.literal("setMode"),
  mode: z.string().min(1).max(64),
  destination: PermissionSuggestionDestinationSchema.optional(),
});

const DirectorySuggestionSchema = z.strictObject({
  type: z.enum(["addDirectories", "removeDirectories"]),
  directories: z.array(z.string().min(1).max(1024)).min(1).max(20),
  destination: PermissionSuggestionDestinationSchema.optional(),
});

export const PermissionSuggestionPayloadSchema = z.discriminatedUnion("type", [
  AddRulesSuggestionSchema,
  SetModeSuggestionSchema,
  DirectorySuggestionSchema,
]);
export type PermissionSuggestionPayload = z.infer<
  typeof PermissionSuggestionPayloadSchema
>;

export const PermissionSuggestionOptionSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  label: z.string().min(1).max(300),
  destination: PermissionSuggestionDestinationSchema.nullable(),
  payload: PermissionSuggestionPayloadSchema,
});
export type PermissionSuggestionOption = z.infer<
  typeof PermissionSuggestionOptionSchema
>;

export const ApprovalQuestionDetailSchema = z.strictObject({
  toolName: z.string().min(1).max(120),
  summary: z.string().min(1).max(1000).nullable(),
  command: z.string().min(1).max(8000).nullable(),
  inputPreview: z.string().min(1).max(8000).nullable(),
  suggestions: z
    .array(PermissionSuggestionOptionSchema)
    .max(MAX_PERMISSION_SUGGESTIONS),
});
export type ApprovalQuestionDetail = z.infer<
  typeof ApprovalQuestionDetailSchema
>;

export const AskUserOptionSchema = z.strictObject({
  label: z.string().min(1).max(300),
  description: z.string().min(1).max(1000).optional(),
  recommended: z.boolean().optional(),
  descriptionWrapOffsets: z.array(z.number().int().nonnegative()).max(200).optional(),
});
export type AskUserOption = z.infer<typeof AskUserOptionSchema>;

export const AskUserQuestionItemSchema = z.strictObject({
  question: z.string().min(1).max(2000),
  questionWrapOffsets: z.array(z.number().int().nonnegative()).max(200).optional(),
  header: z.string().min(1).max(120).optional(),
  multiSelect: z.boolean().default(false),
  allowFreeText: z.boolean().default(true),
  options: z.array(AskUserOptionSchema).max(MAX_ASK_USER_OPTIONS),
});
export type AskUserQuestionItem = z.infer<typeof AskUserQuestionItemSchema>;

export const AskUserQuestionDetailSchema = z.strictObject({
  items: z.array(AskUserQuestionItemSchema).min(1).max(MAX_ASK_USER_ITEMS),
});
export type AskUserQuestionDetail = z.infer<typeof AskUserQuestionDetailSchema>;

export const LoginQuestionDetailSchema = z.strictObject({
  scope: z.enum(["agent", "machine"]),
  reason: z
    .string()
    .min(1)
    .max(400)
    .refine(
      (val) => !URL_SCHEME_PATTERN.test(val) && !hasUnscrubbedHomePath(val),
      "login reason must not contain URLs or unscrubbed home directory paths",
    )
    .nullable(),
});
export type LoginQuestionDetail = z.infer<typeof LoginQuestionDetailSchema>;

export const ApprovalAnswerPayloadSchema = z.strictObject({
  kind: z.literal("approval"),
  decision: z.enum(["allow", "deny"]),
  selectedSuggestionIndexes: z
    .array(z.number().int().nonnegative())
    .max(MAX_PERMISSION_SUGGESTIONS)
    .optional(),
  message: z.string().min(1).max(2000).optional(),
});
export type ApprovalAnswerPayload = z.infer<typeof ApprovalAnswerPayloadSchema>;

export const AskUserAnswerEntrySchema = z
  .strictObject({
    question: z.string().min(1).max(2000),
    selectedLabels: z.array(z.string().min(1).max(300)).max(MAX_ASK_USER_OPTIONS),
    freeText: z.string().min(1).max(4000).optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.selectedLabels.length === 0 && entry.freeText === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["selectedLabels"],
        message: "each answered question must include selectedLabels or freeText",
      });
    }
  });
export type AskUserAnswerEntry = z.infer<typeof AskUserAnswerEntrySchema>;

export const AskUserAnswerPayloadSchema = z.strictObject({
  kind: z.literal("ask_user"),
  answers: z.array(AskUserAnswerEntrySchema).min(1).max(MAX_ASK_USER_ITEMS),
});
export type AskUserAnswerPayload = z.infer<typeof AskUserAnswerPayloadSchema>;

export const SubmitQuestionAnswerPayloadSchema = z.discriminatedUnion("kind", [
  ApprovalAnswerPayloadSchema,
  AskUserAnswerPayloadSchema,
]);
export type SubmitQuestionAnswerPayload = z.infer<
  typeof SubmitQuestionAnswerPayloadSchema
>;

export const ResolvedQuestionAnswerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("approval"),
    decision: z.enum(["allow", "deny"]),
    updatedPermissions: z
      .array(
        PermissionSuggestionPayloadSchema.refine(
          isSafeUpdatedPermission,
          "updatedPermissions destination must be session or localSettings",
        ),
      )
      .max(MAX_PERMISSION_SUGGESTIONS),
    message: z.string().min(1).max(2000).nullable(),
    answeredAt: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({
    kind: z.literal("ask_user"),
    answers: z.array(AskUserAnswerEntrySchema).min(1).max(MAX_ASK_USER_ITEMS),
    answersMap: z.record(z.string(), z.string()),
    answeredAt: z.iso.datetime({ offset: true }),
  }),
]);
export type ResolvedQuestionAnswer = z.infer<
  typeof ResolvedQuestionAnswerSchema
>;

const ClaudeAllowDecisionSchema = z.strictObject({
  behavior: z.literal("allow"),
  updatedPermissions: z
    .array(
      PermissionSuggestionPayloadSchema.refine(
        isSafeUpdatedPermission,
        "updatedPermissions destination must be session or localSettings",
      ),
    )
    .max(MAX_PERMISSION_SUGGESTIONS)
    .optional(),
  updatedInput: z
    .strictObject({
      questions: z.array(z.record(z.string(), z.unknown())).min(1),
      answers: z.record(z.string(), z.string()),
    })
    .optional(),
});

const ClaudeDenyDecisionSchema = z.strictObject({
  behavior: z.literal("deny"),
  message: z.string().min(1).max(2000).optional(),
});

export const ClaudePermissionHookOutputSchema = z.strictObject({
  hookSpecificOutput: z.strictObject({
    hookEventName: z.literal("PermissionRequest"),
    decision: z.discriminatedUnion("behavior", [
      ClaudeAllowDecisionSchema,
      ClaudeDenyDecisionSchema,
    ]),
  }),
});
export type ClaudePermissionHookOutput = z.infer<
  typeof ClaudePermissionHookOutputSchema
>;
