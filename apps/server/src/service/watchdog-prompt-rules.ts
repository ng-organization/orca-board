import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { findBottomMenus, type BottomMenu, type MenuOption } from "./watchdog-bottom-menu.ts";
import { isStoppedByAccountSwitch, matchQuotaErrorText } from "./work-group-supervisor-detectors.ts";

export type WatchdogPromptKind = "approval_prompt" | "quota_prompt" | "trust_prompt";

/** Where to press on a trust dialog; unknown parts are null rather than guessed from position or number. */
interface TrustChoice {
  readonly options: readonly MenuOption[];
  readonly consentOptionIndex: number | null;
  readonly cursorOptionIndex: number | null;
  /** True only when the dialog opens with a known trust question, meets its conditions and the reported status does not speak of something else; without it nothing may be confirmed automatically. */
  readonly questionRecognized: boolean;
  /**
   * The directory written below the title. This module never judges it: whoever presses the key must
   * first check it is the expected one, and must not confirm when it is null. Null means it could not
   * be read for certain (cut off, ambiguous wrapping), or that an "Opened from" line could not.
   */
  readonly shownDirectory: string | null;
  /** The directory after "Opened from"; null when the dialog has no such line. */
  readonly openedFromDirectory: string | null;
}

export interface WatchdogPromptMatch {
  readonly kind: WatchdogPromptKind;
  readonly ruleId: string;
  /** The text that identified the prompt, for evidence. */
  readonly matchedText: string;
  /** Only set for `trust_prompt`. */
  readonly trustChoice: TrustChoice | null;
  /**
   * False when a dialog was only found by the looser screen reading, which text quoting a
   * whole dialog can also satisfy: someone has to look, nothing may be done automatically.
   */
  readonly exactLayout: boolean;
}

/** A question that opens a real trust dialog, with whatever else that wording needs to be told apart. */
interface TrustQuestion {
  readonly question: RegExp;
  /** Some line of the dialog above the options. */
  readonly detail?: RegExp;
  /** The only consent label accepted with this question; defaults to the rule's. */
  readonly consent?: RegExp;
}

/** All parts given must hold at once. */
interface PromptContext {
  /** Some line of the paragraph directly above the options. */
  readonly question?: RegExp;
  /** Some line of the dialog above the options. */
  readonly title?: RegExp;
  /** Some key hint line below the options. */
  readonly hint?: RegExp;
  /** Each pattern matches an option. */
  readonly options?: readonly RegExp[];
}

interface MenuPromptRule {
  readonly id: string;
  readonly kind: WatchdogPromptKind;
  /** Program names the rule belongs to; null = every program. Programs without own rules fall back to all rules. */
  readonly programs: readonly string[] | null;
  /** Each pattern must match an option label. */
  readonly requiredOptions: readonly RegExp[];
  /** At least one context must hold. */
  readonly anyContext: readonly PromptContext[];
  /** Trust rules only: labels that consent to exactly this directory (nothing broader). */
  readonly consent?: RegExp;
  /** Trust rules only: the first line a real dialog may have. */
  readonly trustQuestions?: readonly TrustQuestion[];
}

const DENY_OPTION = /^(?:no|deny|reject|cancel|don['’]t|abort)\b/iu;
const TRUST_DECLINE_OPTION = /^(?:no\b|don['’]t trust\b|exit$)/iu;
/** Only a person may consent to the whole home folder, or to a session a link started (never one of ours). */
const PERSON_ONLY_TRUST = /\bhome (?:folder|directory)\b|\ba link started this session\b/iu;
/** What Claude Code reports on every trust dialog, also when it asks about a repository. */
const TRUST_STATUS_MESSAGE = /^trust this folder$/iu;
const OPENED_FROM_LINE = /^\s*(?:│ )?opened from\b/iu;
const WRAPPED_LINE_PREFIX = /^\s*│ /u;
const DIRECTORY_START = /^(?:[/~]|[A-Za-z]:\\)/u;
const CONFIRM_HINT = /\benter to confirm\b/iu;

/**
 * Prompt boxes per AI program, highest priority first. Approval boxes come first because they
 * display commands and diffs verbatim, which may contain a whole trust or quota box.
 */
const MENU_PROMPT_RULES: readonly MenuPromptRule[] = [
  {
    id: "any.approval_box",
    kind: "approval_prompt",
    programs: null,
    requiredOptions: [/^(?:yes|allow|approve|accept|proceed)\b/iu, DENY_OPTION],
    anyContext: [
      { question: /^(?:do you want to|would you like to|allow|approve)\b.*/iu },
      { title: /^would you like to (?:run|make|apply|grant)\b/iu },
      { options: [/^allow (?:once|for this session)\b/iu] },
    ],
  },
  {
    // The plan dialog offers "Tell Claude what to change" instead of a "No".
    id: "claude.plan_box",
    kind: "approval_prompt",
    programs: ["claude"],
    requiredOptions: [/^yes\b/iu],
    anyContext: [{ question: /\bwould you like to proceed\?$/iu }],
  },
  {
    id: "agy.quota_box",
    kind: "quota_prompt",
    programs: ["agy"],
    requiredOptions: [/^wait until quota resets$/iu],
    anyContext: [
      { title: /^quota limit reached\b/iu },
      { hint: /^keyboard:.*\besc close\b/iu },
      { options: [/^switch model$/iu, /^upgrade your plan$/iu] },
    ],
  },
  {
    id: "claude.limit_menu",
    kind: "quota_prompt",
    programs: ["claude"],
    requiredOptions: [/^(?:stop and )?wait for (?:the )?limit to reset$/iu],
    anyContext: [{ title: /^what do you want to do\?$/iu }, { title: /\blimit\b/iu }],
  },
  {
    id: "claude.trust_box",
    kind: "trust_prompt",
    programs: ["claude"],
    requiredOptions: [TRUST_DECLINE_OPTION],
    anyContext: [
      { title: /^(?:do you trust the files in this folder|trust this folder|trust this repository\b.*)\?$/iu },
      { options: [/^yes, i trust this (?:folder|repository)\b/iu], hint: CONFIRM_HINT },
    ],
    trustQuestions: [
      { question: /^(?:do you trust the files in this folder|trust this (?:folder|repository))\?$/iu },
      { question: /^accessing workspace:$/iu, detail: /^quick safety check:/iu, consent: /^yes, i trust this folder$/iu },
    ],
    consent: /^yes, (?:i trust this (?:folder|repository)|proceed)$/iu,
  },
  {
    id: "agy.trust_box",
    kind: "trust_prompt",
    programs: ["agy"],
    requiredOptions: [TRUST_DECLINE_OPTION],
    anyContext: [{ title: /^do you trust the files in this folder\?$/iu }],
    trustQuestions: [{ question: /^do you trust the files in this folder\?$/iu }],
    consent: /^(?:yes, i )?trust this (?:directory|folder)$/iu,
  },
];

const PROGRAMS_WITH_RULES: ReadonlySet<string> = new Set(MENU_PROMPT_RULES.flatMap((rule) => rule.programs ?? []));
/** Only the dialog that asks the owner a question ends with this choice, sometimes below a rule. */
const QUESTION_CHOICE_LINE = /^\s*(?:[❯›]\s*)?(?:\d{1,2}[.)]\s+)?chat about this$/iu;
const QUESTION_CHOICE_TAIL_LINES = 3;
const QUOTA_ERROR_TAIL_LINES = 6;
/** Source code and commands quote the wording instead of reporting it; an apostrophe inside a word opens no quote. */
const QUOTED_TEXT = /"[^"]*"|`[^`]*`|(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu;
const GREP_HIT_LINE = /^\s*\S+:\d+:/u;

function hasOption(menu: BottomMenu, pattern: RegExp): boolean {
  return menu.options.some((option) => pattern.test(option.label));
}

function contextHolds(menu: BottomMenu, context: PromptContext): boolean {
  const { question, title, hint, options } = context;
  return (
    (question === undefined || [...menu.question, menu.question.join(" ")].some((line) => question.test(line))) &&
    (title === undefined || menu.header.some((line) => title.test(line))) &&
    (hint === undefined || menu.hints.some((line) => hint.test(line))) &&
    (options === undefined || options.every((pattern) => hasOption(menu, pattern)))
  );
}

/**
 * Joins a wrapped directory only where it was certainly cut mid-word: every line but the last fills the
 * screen and no line holds a space. Breaks at a space may have swallowed it, so those are not guessed.
 */
function readDirectory(lines: readonly string[], ruleWidth: number | null): string | null {
  const [first = ""] = lines;
  const wrapped = WRAPPED_LINE_PREFIX.test(first);
  if (wrapped ? lines.length < 2 : lines.length !== 1) return null;
  const parts = wrapped ? lines.map((line) => line.replace(WRAPPED_LINE_PREFIX, "")) : [first.trim()];
  const cutMidWord = lines.every((line, idx) =>
    WRAPPED_LINE_PREFIX.test(line) && (idx === lines.length - 1 || line.length + 1 === ruleWidth)) && !parts.some((part) => /\s/u.test(part));
  const directory = parts.join("");
  return (!wrapped || cutMidWord) && DIRECTORY_START.test(directory) && !/…|\.{3}/u.test(directory) ? directory : null;
}

/** The directory lines follow the title, with or without a blank line between. */
function readDirectories(menu: BottomMenu, questions: readonly TrustQuestion[]): Pick<TrustChoice, "shownDirectory" | "openedFromDirectory"> {
  const unread = { shownDirectory: null, openedFromDirectory: null };
  const [[title = "", ...belowTitle] = [], nextParagraph = []] = menu.paragraphs;
  if (!menu.exactLayout || !questions.some(({ question }) => question.test(title.trim()))) return unread;
  const lines = belowTitle.length > 0 ? belowTitle : nextParagraph;
  const openedFromIdx = lines.findIndex((line) => OPENED_FROM_LINE.test(line));
  if (openedFromIdx === -1) return { ...unread, shownDirectory: readDirectory(lines, menu.ruleWidth) };
  const shownDirectory = readDirectory(lines.slice(0, openedFromIdx), menu.ruleWidth);
  const openedFromLines = lines.slice(openedFromIdx).map((line) => line.replace(/^\s*opened from\s+/iu, ""));
  const openedFromDirectory = readDirectory(openedFromLines, menu.ruleWidth);
  return shownDirectory === null || openedFromDirectory === null ? unread : { shownDirectory, openedFromDirectory };
}

function buildTrustChoice(menu: BottomMenu, consent: RegExp, questions: readonly TrustQuestion[]): TrustChoice {
  const consenting = menu.options.flatMap((option, idx) => (consent.test(option.label) ? [idx] : []));
  const consentOptionIndex = consenting.length === 1 ? (consenting[0] ?? null) : null;
  const consentLabel = consentOptionIndex === null ? "" : (menu.options[consentOptionIndex]?.label ?? "");
  return {
    options: menu.options,
    consentOptionIndex,
    cursorOptionIndex: menu.cursorOptionIndex,
    ...readDirectories(menu, questions),
    questionRecognized: !PERSON_ONLY_TRUST.test([...menu.header, ...menu.options.map(({ label }) => label)].join(" ")) && questions.some((entry) =>
      entry.question.test(menu.header[0] ?? "") &&
      (entry.detail === undefined || menu.header.some((line) => entry.detail?.test(line) === true)) &&
      (entry.consent ?? consent).test(consentLabel)),
  };
}

function ruleApplies(rule: MenuPromptRule, aiProgram: string): boolean {
  return rule.programs === null || rule.programs.includes(aiProgram) || !PROGRAMS_WITH_RULES.has(aiProgram);
}

function matchMenuRules(menu: BottomMenu, aiProgram: string, skippedKinds: ReadonlySet<WatchdogPromptKind>): WatchdogPromptMatch | null {
  for (const rule of MENU_PROMPT_RULES) {
    if (!ruleApplies(rule, aiProgram) || skippedKinds.has(rule.kind)) continue;
    if (!rule.requiredOptions.every((pattern) => hasOption(menu, pattern))) continue;
    if (!rule.anyContext.some((context) => contextHolds(menu, context))) continue;
    return {
      kind: rule.kind,
      ruleId: rule.id,
      matchedText: menu.question[0] ?? menu.options[0]?.label ?? rule.id,
      trustChoice: rule.consent !== undefined ? buildTrustChoice(menu, rule.consent, rule.trustQuestions ?? []) : null,
      exactLayout: menu.exactLayout,
    };
  }
  return null;
}

/** Asking the owner something is a normal wait, although its Yes/No choices look like an approval box. */
function isAskingQuestion(status: HerdrStatus | null, screenLines: readonly string[]): boolean {
  if (status?.state === "blocked" && status.kind === "question") return true;
  return screenLines.filter((line) => line.trim().length > 0).slice(-QUESTION_CHOICE_TAIL_LINES)
    .some((line) => QUESTION_CHOICE_LINE.test(line));
}

/** Plain quota wording counts only once the terminal itself reports `error`. */
function matchQuotaErrorStatus(status: HerdrStatus, screenLines: readonly string[]): WatchdogPromptMatch | null {
  if (status.state !== "error") return null;
  const tail = screenLines.filter((line) => line.trim().length > 0).slice(-QUOTA_ERROR_TAIL_LINES);
  const candidates = [status.msg ?? "", ...tail.filter((line) => !GREP_HIT_LINE.test(line)).map((line) => line.replace(QUOTED_TEXT, " "))];
  const matchedText = candidates.find((line) => matchQuotaErrorText(line) !== null);
  return matchedText === undefined
    ? null
    : { kind: "quota_prompt", ruleId: "any.quota_error", matchedText: matchedText.trim(), trustChoice: null, exactLayout: true };
}

export interface MatchTerminalPromptInput {
  /** "agy", "claude" or any other program name. */
  readonly aiProgram: string;
  readonly status: HerdrStatus | null;
  /** Screen tail, top to bottom, untrimmed. */
  readonly screenLines: readonly string[];
}

function findMenuPrompt({ aiProgram, screenLines }: MatchTerminalPromptInput, allowQuota: boolean, asking: boolean): WatchdogPromptMatch | null {
  const skippedKinds = new Set<WatchdogPromptKind>([
    ...(allowQuota ? [] : ["quota_prompt" as const]), ...(asking ? ["approval_prompt" as const] : []),
  ]);
  return findBottomMenus(screenLines).map((menu) => matchMenuRules(menu, aiProgram, skippedKinds)).find((found) => found !== null) ?? null;
}

/** True when the report cannot be about a trust dialog: an error, any kind but `permission`, or another message. */
function reportsSomethingElse({ state, kind, msg }: HerdrStatus): boolean {
  const reportedKind = kind?.trim() ?? "";
  const message = msg?.trim() ?? "";
  return state === "error" || (reportedKind.length > 0 && reportedKind !== "permission") ||
    (message.length > 0 && !TRUST_STATUS_MESSAGE.test(message));
}

/**
 * Decides which prompt a live terminal is stopped on. Approval wins over everything: by box
 * structure first, then by the program's own `blocked` + `permission` report, unless that report
 * itself names the trust dialog on the screen. A program that reports `blocked` on an unrecognised
 * box still needs someone, unless it is asking a question. A trust dialog on the screen of a program
 * that reports something else may be quoted text, so it is never offered for automatic confirmation.
 */
export function matchTerminalPrompt(input: MatchTerminalPromptInput): WatchdogPromptMatch | null {
  const { status, screenLines } = input;
  const allowQuota = !isStoppedByAccountSwitch(screenLines.join("\n")) && !isStoppedByAccountSwitch(status?.msg ?? "");
  const asking = isAskingQuestion(status, screenLines);
  const fromMenu = findMenuPrompt(input, allowQuota, asking);
  if (fromMenu?.kind === "approval_prompt") return fromMenu;
  const trustChoice = fromMenu?.trustChoice ?? null;
  const contradicted = trustChoice !== null && status !== null && reportsSomethingElse(status);
  if (trustChoice !== null && !contradicted && TRUST_STATUS_MESSAGE.test(status?.msg?.trim() ?? "")) return fromMenu;
  if (status?.state === "blocked" && status.kind === "permission") {
    return { kind: "approval_prompt", ruleId: "any.permission_status", matchedText: status.msg ?? "permission", trustChoice: null, exactLayout: true };
  }
  if (status === null || (fromMenu !== null && !contradicted)) return fromMenu;
  if (status.state === "blocked" && !asking) {
    return { kind: "approval_prompt", ruleId: "any.blocked_status", matchedText: status.msg ?? status.kind ?? "blocked", trustChoice: null, exactLayout: true };
  }
  if (fromMenu !== null && trustChoice !== null) return { ...fromMenu, trustChoice: { ...trustChoice, questionRecognized: false } };
  if (!allowQuota) return null;
  return matchQuotaErrorStatus(status, screenLines);
}
