import { z } from "zod";
import { RoleInstanceIdSchema, type RoleInstanceId } from "./identifiers.ts";
import {
  hasControlOrFormatChars,
  hasUnscrubbedHomePath,
} from "./session-identifiers.ts";

export { RoleInstanceIdSchema, type RoleInstanceId };

const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const ROLE_QUESTION_ID_PATTERN = /^rq:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const ROLE_REPORT_ID_PATTERN = /^rpt:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const LIAISON_NOTE_ID_PATTERN = /^nte:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const SCOPE_REQUEST_ID_PATTERN = /^scr:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const PANEL_REVIEW_ID_PATTERN = /^pnl:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const PANEL_MEMBER_ID_PATTERN = /^pm:[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/u;
const PANEL_ITEM_ID_PATTERN = /^pi:[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/u;
const DIVERGENCE_ID_PATTERN = /^div:[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/u;
const HUB_ALERT_ID_PATTERN = /^alt:[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/u;
const WAKE_RULE_ID_PATTERN = /^wr:[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/u;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,159}$/u;
const CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/u;
const SAFE_OPTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SAFE_HTTPS_URL_PATTERN = /^https:\/\/[^\s"'`<>]+$/u;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const SECRET_TOKEN_PATTERN =
  /(?:\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\bya29\.[A-Za-z0-9._-]{20,}|\bsk-[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAIza[0-9A-Za-z_-]{20,}|\bA(?:KIA|SIA)[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,})/u;
const TILDE_CREDENTIAL_PATH_PATTERN =
  /(?:^|[^A-Za-z0-9_.~/-])~\/+(?:\.claude|\.gemini|\.config\/+orca-board|\.ssh|\.aws|\.gnupg|\.netrc|\.kube)(?:\/|[^A-Za-z0-9_.-]|$)/u;

function hasDisallowedMultilineControl(value: string): boolean {
  return hasControlOrFormatChars(value.replace(/[\t\n\r]/gu, ""));
}

export function hasSensitiveTextLeak(value: string): boolean {
  return (
    hasUnscrubbedHomePath(value) ||
    TILDE_CREDENTIAL_PATH_PATTERN.test(value) ||
    EMAIL_PATTERN.test(value) ||
    SECRET_TOKEN_PATTERN.test(value)
  );
}

function createPrefixedIdSchema(
  name: string,
  prefix: string,
  pattern: RegExp,
  minLen: number,
  maxLen: number,
): z.ZodString {
  return z
    .string()
    .min(minLen)
    .max(maxLen)
    .regex(
      pattern,
      `${name} must be an opaque ${prefix}<id> identifier without host paths or control characters`,
    );
}

export const RoleQuestionIdSchema = createPrefixedIdSchema(
  "questionId",
  "rq:",
  ROLE_QUESTION_ID_PATTERN,
  11,
  67,
);
export type RoleQuestionId = z.infer<typeof RoleQuestionIdSchema>;

export const RoleReportIdSchema = createPrefixedIdSchema(
  "reportId",
  "rpt:",
  ROLE_REPORT_ID_PATTERN,
  12,
  68,
);
export type RoleReportId = z.infer<typeof RoleReportIdSchema>;

export const LiaisonNoteIdSchema = createPrefixedIdSchema(
  "noteId",
  "nte:",
  LIAISON_NOTE_ID_PATTERN,
  12,
  68,
);
export type LiaisonNoteId = z.infer<typeof LiaisonNoteIdSchema>;

export const ScopeChangeRequestIdSchema = createPrefixedIdSchema(
  "requestId",
  "scr:",
  SCOPE_REQUEST_ID_PATTERN,
  12,
  68,
);
export type ScopeChangeRequestId = z.infer<typeof ScopeChangeRequestIdSchema>;

export const PanelReviewIdSchema = createPrefixedIdSchema(
  "panelReviewId",
  "pnl:",
  PANEL_REVIEW_ID_PATTERN,
  12,
  68,
);
export type PanelReviewId = z.infer<typeof PanelReviewIdSchema>;

export const PanelMemberIdSchema = createPrefixedIdSchema(
  "memberId",
  "pm:",
  PANEL_MEMBER_ID_PATTERN,
  7,
  67,
);
export type PanelMemberId = z.infer<typeof PanelMemberIdSchema>;

export const PanelItemIdSchema = createPrefixedIdSchema(
  "itemId",
  "pi:",
  PANEL_ITEM_ID_PATTERN,
  7,
  67,
);
export type PanelItemId = z.infer<typeof PanelItemIdSchema>;

export const DivergenceIdSchema = createPrefixedIdSchema(
  "divergenceId",
  "div:",
  DIVERGENCE_ID_PATTERN,
  8,
  68,
);
export type DivergenceId = z.infer<typeof DivergenceIdSchema>;

export const HubAlertIdSchema = createPrefixedIdSchema(
  "alertId",
  "alt:",
  HUB_ALERT_ID_PATTERN,
  12,
  68,
);
export type HubAlertId = z.infer<typeof HubAlertIdSchema>;

export const WakeRuleIdSchema = createPrefixedIdSchema(
  "ruleId",
  "wr:",
  WAKE_RULE_ID_PATTERN,
  6,
  67,
);
export type WakeRuleId = z.infer<typeof WakeRuleIdSchema>;

export const GitCommitShaSchema = z
  .string()
  .length(40)
  .regex(GIT_COMMIT_SHA_PATTERN, "commitSha must be a 40-character lowercase hex SHA-1");
export type GitCommitSha = z.infer<typeof GitCommitShaSchema>;

export const GitBlobOidSchema = z
  .string()
  .length(40)
  .regex(GIT_COMMIT_SHA_PATTERN, "blobOid must be a 40-character lowercase hex git blob OID");
export type GitBlobOid = z.infer<typeof GitBlobOidSchema>;

export const Sha256HexSchema = z
  .string()
  .length(64)
  .regex(SHA256_HEX_PATTERN, "sha256 must be a 64-character lowercase hex digest");
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

export const ModelNameSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(MODEL_NAME_PATTERN, "model name must contain only safe identifier characters");
export type ModelName = z.infer<typeof ModelNameSchema>;

export const CapabilityNameSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(CAPABILITY_NAME_PATTERN, "capability must be a lower_snake_case identifier");
export type CapabilityName = z.infer<typeof CapabilityNameSchema>;

export const SafeOptionIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SAFE_OPTION_ID_PATTERN, "optionId must be a safe identifier");
export type SafeOptionId = z.infer<typeof SafeOptionIdSchema>;

export const SafeHttpsUrlSchema = z
  .string()
  .min(10)
  .max(1000)
  .regex(SAFE_HTTPS_URL_PATTERN, "evidence URL must be an https:// URL")
  .refine(
    (value) => !hasControlOrFormatChars(value) && !hasSensitiveTextLeak(value),
    "evidence URL must not contain control characters or sensitive paths/tokens",
  );
export type SafeHttpsUrl = z.infer<typeof SafeHttpsUrlSchema>;

function isSafeRepoRelativePath(value: string): boolean {
  if (
    value !== value.trim() ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("\\") ||
    hasControlOrFormatChars(value) ||
    hasUnscrubbedHomePath(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export const ScopePatternSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    isSafeRepoRelativePath,
    "scope path/pattern must be a normalized repo-relative path without traversal or host paths",
  );
export type ScopePattern = z.infer<typeof ScopePatternSchema>;

export const SanitizedRepoRelativePathSchema = ScopePatternSchema.refine(
  (value) => !value.includes("*") && !value.includes("?") && !value.includes("["),
  "repo-relative file path must not contain glob wildcards",
);
export type SanitizedRepoRelativePath = z.infer<
  typeof SanitizedRepoRelativePathSchema
>;

export function createSanitizedTextSchema(maxLen: number): z.ZodString {
  return z
    .string()
    .min(1)
    .max(maxLen)
    .refine((value) => value.trim().length > 0, "text must not be blank")
    .refine(
      (value) => !hasDisallowedMultilineControl(value),
      "text must not contain disallowed control or bidi characters",
    )
    .refine(
      (value) => !hasSensitiveTextLeak(value),
      "text must not contain unscrubbed home paths, credential paths, emails, or tokens",
    );
}

export const SafeShortTextSchema = createSanitizedTextSchema(300);
export const SafeSummaryTextSchema = createSanitizedTextSchema(2000);
export const SafeBodyTextSchema = createSanitizedTextSchema(8000);

export const IssueNumberSchema = z.number().int().min(1);
export const PositiveRevisionSchema = z.number().int().min(1);
export const AccountSlotSchema = z.number().int().min(1).max(10000);
