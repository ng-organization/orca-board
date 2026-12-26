import { unwrapOutermostClaudePastedContent } from "./claude-pasted-content.ts";

const CLAUDE_LOCAL_COMMAND_BLOCK_RE =
  /^\s*<(local-command-[a-z0-9-]+|command-name|command-message|command-args)\b[^>]*>[\s\S]*<\/\1>\s*$/iu;
const CLAUDE_LOCAL_COMMAND_MULTI_BLOCK_RE =
  /^(?:\s*<(local-command-[a-z0-9-]+|command-name|command-message|command-args)\b[^>]*>[\s\S]*?<\/\1>\s*)+$/iu;
const CLAUDE_SLASH_COMMAND_WRAPPER_RE =
  /^(?:\s*<(command-name|command-message|command-args)\b[^>]*>[\s\S]*?<\/\1>\s*)+$/iu;
const CLAUDE_COMMAND_NAME_RE =
  /<command-name\b[^>]*>([\s\S]*?)<\/command-name>/iu;
const CLAUDE_COMMAND_ARGS_RE =
  /<command-args\b[^>]*>([\s\S]*?)<\/command-args>/iu;
const CLAUDE_SKILL_BASE_DIR_RE =
  /^\s*Base directory for this skill:[ \t]*([^\r\n]+)/u;
const CLAUDE_SYSTEM_REMINDER_RE =
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu;
const CLAUDE_TASK_NOTIFICATION_PREFIX_RE = /^\s*<task-notification\b/iu;

const AGY_USER_REQUEST_TAG_RE = /<USER_REQUEST\b[^>]*>([\s\S]*)<\/USER_REQUEST>/iu;
const AGY_UNCLOSED_USER_REQUEST_RE = /<USER_REQUEST\b[^>]*>([\s\S]*)$/iu;
const AGY_STRIPPED_SYSTEM_TAGS_RE =
  /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/giu;

export interface ClaudeConversationOwnerText {
  readonly text: string;
  readonly isSlashCommand: boolean;
}

function extractClaudeTextBlock(rawItem: unknown): string | null {
  if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
    return null;
  }
  if (!("type" in rawItem) || rawItem.type !== "text") {
    return null;
  }
  if (!("text" in rawItem) || typeof rawItem.text !== "string") {
    return null;
  }
  return rawItem.text;
}

interface ClaudeOwnerRecordLike {
  readonly type: string;
  readonly isMeta?: boolean | undefined;
  readonly isSidechain?: boolean | undefined;
  readonly isCompactSummary?: boolean | undefined;
  readonly operation?: unknown;
  readonly content?: unknown;
  readonly attachment?: Readonly<Record<string, unknown>> | undefined;
  readonly message?: Readonly<Record<string, unknown>> | undefined;
}

interface AgyOwnerStepLike {
  readonly type: string;
  readonly content?: string | undefined;
}

function isClaudeNonHumanWrapper(text: string): boolean {
  return (
    CLAUDE_LOCAL_COMMAND_BLOCK_RE.test(text) ||
    CLAUDE_LOCAL_COMMAND_MULTI_BLOCK_RE.test(text) ||
    CLAUDE_TASK_NOTIFICATION_PREFIX_RE.test(text)
  );
}

function cleanClaudeOwnerBodyText(text: string): string {
  const withoutReminders = text.replace(CLAUDE_SYSTEM_REMINDER_RE, "");
  return unwrapOutermostClaudePastedContent(withoutReminders).trim();
}

function extractClaudeSlashCommandText(rawText: string): string | null {
  if (!CLAUDE_SLASH_COMMAND_WRAPPER_RE.test(rawText)) {
    return null;
  }
  const rawName = CLAUDE_COMMAND_NAME_RE.exec(rawText)?.[1]?.trim() ?? "";
  if (rawName.length === 0) {
    return null;
  }
  const command = rawName.startsWith("/") ? rawName : `/${rawName}`;
  const rawArgs = CLAUDE_COMMAND_ARGS_RE.exec(rawText)?.[1]?.trim() ?? "";
  return rawArgs.length > 0 ? `${command} ${rawArgs}` : command;
}

function cleanClaudeTextItem(
  rawText: string,
  includeSlashCommands: boolean,
): ClaudeConversationOwnerText | null {
  if (includeSlashCommands) {
    const slashCommand = extractClaudeSlashCommandText(rawText);
    if (slashCommand !== null) {
      return { text: slashCommand, isSlashCommand: true };
    }
  }
  if (isClaudeNonHumanWrapper(rawText)) {
    return null;
  }
  const cleaned = cleanClaudeOwnerBodyText(rawText);
  return cleaned.length > 0 ? { text: cleaned, isSlashCommand: false } : null;
}

function extractClaudeTextItems(items: readonly unknown[]): readonly string[] {
  const rawTexts: string[] = [];
  for (const rawItem of items) {
    const rawText = extractClaudeTextBlock(rawItem);
    if (rawText !== null) {
      rawTexts.push(rawText);
    }
  }
  return rawTexts;
}

function extractClaudeOwnerFromArray(
  items: readonly unknown[],
  includeSlashCommands: boolean,
): ClaudeConversationOwnerText | null {
  const rawTexts = extractClaudeTextItems(items);
  if (
    includeSlashCommands &&
    rawTexts.length > 0 &&
    rawTexts.every((raw) => CLAUDE_SLASH_COMMAND_WRAPPER_RE.test(raw))
  ) {
    const joinedCommand = extractClaudeSlashCommandText(rawTexts.join("\n"));
    if (joinedCommand !== null) {
      return { text: joinedCommand, isSlashCommand: true };
    }
  }
  const textParts: string[] = [];
  let hasSlashCommand = false;
  for (const rawText of rawTexts) {
    const cleaned = cleanClaudeTextItem(rawText, includeSlashCommands);
    if (cleaned !== null) {
      textParts.push(cleaned.text);
      if (cleaned.isSlashCommand) hasSlashCommand = true;
    }
  }
  const combined = textParts.join("\n").trim();
  if (combined.length === 0) {
    return null;
  }
  return {
    text: combined,
    isSlashCommand: hasSlashCommand && textParts.length === 1,
  };
}

function extractClaudeOwnerDetails(
  content: unknown,
  includeSlashCommands: boolean,
): ClaudeConversationOwnerText | null {
  if (typeof content === "string") {
    return cleanClaudeTextItem(content, includeSlashCommands);
  }
  if (!Array.isArray(content)) {
    return null;
  }
  return extractClaudeOwnerFromArray(content, includeSlashCommands);
}

export function isClaudeIgnoredMetaOrSidechain(rec: ClaudeOwnerRecordLike): boolean {
  return rec.isMeta === true || rec.isSidechain === true;
}

export function isClaudeOwnerRecord(rec: ClaudeOwnerRecordLike): boolean {
  return (
    !isClaudeIgnoredMetaOrSidechain(rec) &&
    rec.isCompactSummary !== true &&
    rec.type === "user"
  );
}

export function getClaudeRecordContent(rec: ClaudeOwnerRecordLike): unknown {
  return rec.message?.["content"] ?? rec.content;
}

export function extractClaudeOwnerTextFromContent(content: unknown): string | null {
  return extractClaudeOwnerDetails(content, false)?.text ?? null;
}

export function extractClaudeConversationOwnerFromContent(
  content: unknown,
): ClaudeConversationOwnerText | null {
  return extractClaudeOwnerDetails(content, true);
}

export function extractClaudeQueuedHumanText(content: unknown): string | null {
  return extractClaudeConversationOwnerFromContent(content)?.text ?? null;
}

export function extractClaudeSkillLoadNameFromContent(content: unknown): string | null {
  const rawText =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? extractClaudeTextItems(content).join("\n")
        : null;
  if (rawText === null) {
    return null;
  }
  const match = CLAUDE_SKILL_BASE_DIR_RE.exec(rawText);
  const rawDir = match?.[1]?.trim().replace(/[/\\]+$/u, "") ?? "";
  if (rawDir.length === 0) {
    return null;
  }
  const segments = rawDir.split(/[/\\]+/u).filter((s) => s.length > 0);
  const skillName = segments[segments.length - 1] ?? "";
  for (let i = 0; i < skillName.length; i += 1) {
    const code = skillName.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  if (skillName.length === 0 || skillName === "." || skillName === "..") {
    return null;
  }
  return skillName.slice(0, 200);
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isHumanQueuedCommandAttachment(
  attachment: Readonly<Record<string, unknown>> | undefined,
): attachment is Readonly<Record<string, unknown>> {
  if (attachment === undefined) return false;
  if (readTrimmedString(attachment["type"]) !== "queued_command") return false;
  if (attachment["commandMode"] === "task-notification") return false;
  const origin = attachment["origin"];
  return (
    typeof origin === "object" &&
    origin !== null &&
    !Array.isArray(origin) &&
    "kind" in origin &&
    origin.kind === "human"
  );
}

export function extractClaudeOwnerMessageFromRecord(
  rec: ClaudeOwnerRecordLike,
): string | null {
  if (isClaudeOwnerRecord(rec)) {
    return extractClaudeOwnerTextFromContent(getClaudeRecordContent(rec));
  }
  if (isClaudeIgnoredMetaOrSidechain(rec)) {
    return null;
  }
  if (rec.type === "attachment") {
    return isHumanQueuedCommandAttachment(rec.attachment)
      ? extractClaudeOwnerTextFromContent(rec.attachment["prompt"])
      : null;
  }
  if (rec.type === "queue-operation") {
    return readTrimmedString(rec.operation) === "enqueue"
      ? extractClaudeOwnerTextFromContent(rec.content)
      : null;
  }
  return null;
}

export function stripAgyUserWrappers(rawContent: string): string {
  const match = AGY_USER_REQUEST_TAG_RE.exec(rawContent);
  if (match?.[1] !== undefined) {
    return match[1].trim();
  }
  const withoutSystem = rawContent.replace(AGY_STRIPPED_SYSTEM_TAGS_RE, "");
  const unclosed = AGY_UNCLOSED_USER_REQUEST_RE.exec(withoutSystem);
  if (unclosed?.[1] !== undefined) {
    return unclosed[1].trim();
  }
  return withoutSystem.trim();
}

export function isAgyOwnerStep(step: AgyOwnerStepLike): boolean {
  return step.type === "USER_INPUT";
}

export function extractAgyOwnerMessageFromStep(
  step: AgyOwnerStepLike,
): string | null {
  if (!isAgyOwnerStep(step)) {
    return null;
  }
  const stripped = stripAgyUserWrappers(step.content ?? "").trim();
  return stripped.length > 0 ? stripped : null;
}
