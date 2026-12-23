import type { SlashCommand } from "@orca-board/contract";
import { buildPickerOptionIds } from "./composer-picker-shared.ts";

const WHITESPACE_RE = /\s/u;
const NAME_TOKEN_SPLIT_RE = /[:_./-]+/u;
const DESCRIPTION_WORD_RE = /[\p{L}\p{N}]+/gu;

export interface IndexedSlashCommand {
  readonly command: SlashCommand;
  readonly index: number;
  readonly nameLower: string;
  readonly nameTokens: readonly string[];
  readonly aliasLowers: readonly string[];
  readonly aliasTokenGroups: readonly (readonly string[])[];
  readonly aliasTokens: readonly string[];
  readonly descriptionLower: string;
  readonly descriptionWords: readonly string[];
}

function splitNameTokens(lower: string): readonly string[] {
  return lower.split(NAME_TOKEN_SPLIT_RE).filter((token) => token.length > 0);
}

function extractDescriptionWords(descriptionLower: string): readonly string[] {
  const words = new Set<string>();
  for (const part of descriptionLower.split(WHITESPACE_RE)) {
    if (part.length > 0) words.add(part);
  }
  for (const match of descriptionLower.matchAll(DESCRIPTION_WORD_RE)) {
    const token = match[0];
    if (token.length > 0) words.add(token);
  }
  return Array.from(words);
}

function hasNonAsciiChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

function commonPrefixLength(token: string, query: string, queryOffset: number): number {
  const maxLen = Math.min(token.length, query.length - queryOffset);
  let len = 0;
  while (len < maxLen && token.charCodeAt(len) === query.charCodeAt(queryOffset + len)) {
    len += 1;
  }
  return len;
}

interface AbbrevMatchContext {
  readonly tokens: readonly string[];
  readonly query: string;
  readonly failed: Uint8Array;
}

function searchTokenAbbrevChoices(
  ctx: AbbrevMatchContext,
  tokenIndex: number,
  queryIndex: number,
  nextBucket: number,
): boolean {
  for (let t = tokenIndex; t < ctx.tokens.length; t += 1) {
    const take = commonPrefixLength(ctx.tokens[t] ?? "", ctx.query, queryIndex);
    for (let len = take; len >= 1; len -= 1) {
      if (matchTokenAbbrevFrom(ctx, t + 1, queryIndex + len, nextBucket)) {
        return true;
      }
    }
  }
  return false;
}

function matchTokenAbbrevFrom(
  ctx: AbbrevMatchContext,
  tokenIndex: number,
  queryIndex: number,
  matchedTokens: number,
): boolean {
  if (queryIndex === ctx.query.length) return matchedTokens >= 2;
  const remainingChars = ctx.query.length - queryIndex;
  const neededTokens = Math.max(0, 2 - matchedTokens);
  if (
    tokenIndex >= ctx.tokens.length ||
    ctx.tokens.length - tokenIndex < neededTokens ||
    remainingChars < neededTokens
  ) {
    return false;
  }
  const bucket = Math.min(2, matchedTokens);
  const stateIdx = (tokenIndex * ctx.query.length + queryIndex) * 3 + bucket;
  if (ctx.failed[stateIdx] === 1) return false;
  if (searchTokenAbbrevChoices(ctx, tokenIndex, queryIndex, Math.min(2, bucket + 1))) {
    return true;
  }
  ctx.failed[stateIdx] = 1;
  return false;
}

function matchesMultiTokenAbbrev(tokens: readonly string[], queryLower: string): boolean {
  if (queryLower.length < 2 || tokens.length < 2) return false;
  let totalTokenChars = 0;
  for (const token of tokens) {
    totalTokenChars += token.length;
  }
  if (queryLower.length > totalTokenChars) return false;
  const failed = new Uint8Array(tokens.length * queryLower.length * 3);
  return matchTokenAbbrevFrom({ tokens, query: queryLower, failed }, 0, 0, 0);
}

/**
 * Extracts the active slash-command filter query when the composer value starts
 * with `/` and still consists of a single token (before any whitespace).
 */
export function extractSlashQuery(text: string): string | null {
  if (!text.startsWith("/") || WHITESPACE_RE.test(text)) {
    return null;
  }
  return text.slice(1);
}

/**
 * Pre-computes lowercase tokens for fast tiered fuzzy filtering across hundreds of commands.
 */
export function indexSlashCommands(
  commands: readonly SlashCommand[],
): readonly IndexedSlashCommand[] {
  return commands.map((command, index) => {
    const nameLower = command.name.toLowerCase();
    const aliasLowers = command.aliases.map((alias) => alias.toLowerCase());
    const aliasTokenGroups = aliasLowers.map(splitNameTokens);
    const descriptionLower = command.description.toLowerCase();
    return {
      command,
      index,
      nameLower,
      nameTokens: splitNameTokens(nameLower),
      aliasLowers,
      aliasTokenGroups,
      aliasTokens: aliasTokenGroups.flat(),
      descriptionLower,
      descriptionWords: extractDescriptionWords(descriptionLower),
    };
  });
}

function scorePrefixTiers(entry: IndexedSlashCommand, queryLower: string): number | null {
  if (entry.nameLower === queryLower) return 0;
  if (entry.aliasLowers.includes(queryLower)) return 1;
  if (entry.nameLower.startsWith(queryLower)) return 2;
  if (entry.aliasLowers.some((alias) => alias.startsWith(queryLower))) return 3;
  if (
    entry.nameTokens.some((token) => token.startsWith(queryLower)) ||
    entry.aliasTokens.some((token) => token.startsWith(queryLower))
  ) {
    return 4;
  }
  return null;
}

function scoreIndexedCommand(
  entry: IndexedSlashCommand,
  queryLower: string,
  allowSubstring: boolean,
): number | null {
  const prefixRank = scorePrefixTiers(entry, queryLower);
  if (prefixRank !== null) return prefixRank;
  if (
    matchesMultiTokenAbbrev(entry.nameTokens, queryLower) ||
    entry.aliasTokenGroups.some((tokens) => matchesMultiTokenAbbrev(tokens, queryLower))
  ) {
    return 5;
  }
  if (
    allowSubstring &&
    (entry.nameLower.includes(queryLower) ||
      entry.aliasLowers.some((alias) => alias.includes(queryLower)))
  ) {
    return 6;
  }
  if (entry.descriptionWords.some((word) => word.startsWith(queryLower))) {
    return 7;
  }
  if (allowSubstring && entry.descriptionLower.includes(queryLower)) {
    return 8;
  }
  return null;
}

/**
 * Filters and ranks slash commands across Claude Code and agy using tiered fuzzy matching:
 * exact name > exact alias > name prefix > alias prefix > token prefix >
 * multi-token acronym/abbreviation > name/alias substring > description word prefix >
 * description text substring, preserving original order within each rank.
 */
export function filterSlashCommands(
  indexed: readonly IndexedSlashCommand[],
  query: string,
): readonly SlashCommand[] {
  const queryLower = query.toLowerCase();
  if (queryLower.length === 0) {
    return indexed.map((entry) => entry.command);
  }
  const allowSubstring = queryLower.length >= 2 || hasNonAsciiChar(queryLower);
  const scored: { readonly command: SlashCommand; readonly rank: number; readonly index: number }[] = [];
  for (const entry of indexed) {
    const rank = scoreIndexedCommand(entry, queryLower, allowSubstring);
    if (rank !== null) {
      scored.push({ command: entry.command, rank, index: entry.index });
    }
  }
  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return scored.map((item) => item.command);
}

/**
 * Formats a picked command for insertion at the start of the composer.
 */
export function formatSelectedSlashCommand(name: string): string {
  return `/${name} `;
}

/**
 * Generates stable, unique, valid HTML option IDs keyed by command name.
 */
export function buildSlashOptionIds(
  listboxId: string,
  commands: readonly SlashCommand[],
): readonly string[] {
  return buildPickerOptionIds(
    listboxId,
    "cmd",
    commands.map((command) => command.name),
  );
}
