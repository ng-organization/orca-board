/*
 * A thin reader of shell command lines: enough to tell which programs run, with which words and redirections.
 * It never guesses. Syntax it does not follow (functions, arrays, [[ ]], (( )), an open quote) makes the whole line
 * unreadable, and what is inside $( ), backticks and <( ) is skipped. Every step moves forward, so the time is linear.
 */

export interface ShellWord {
  /** Quotes removed. An expansion leaves its "$" behind. */
  readonly text: string;
  /** False when the shell would put something else in its place: an expansion, a leading ~ or a leading brace list. */
  readonly known: boolean;
}

export interface SimpleCommand {
  readonly kind: "command";
  /** The program and its arguments, without leading keywords and VAR=value. Empty for a bare redirection. */
  readonly words: readonly ShellWord[];
  readonly writesTo: readonly ShellWord[];
  readonly readsFrom: readonly ShellWord[];
  /** Input comes from a pipe, a heredoc or a here-string. */
  readonly hasInput: boolean;
  readonly afterOr: boolean;
  /** Part of a pipeline or in the background, so a cd in it does not last. */
  readonly isolated: boolean;
}

export type ShellNode = SimpleCommand | { readonly kind: "subshell"; readonly nodes: readonly ShellNode[] };

interface Scanner {
  readonly text: string;
  at: number;
  depth: number;
  failed: boolean;
}

interface CommandDraft {
  readonly words: ShellWord[];
  readonly writesTo: ShellWord[];
  readonly readsFrom: ShellWord[];
  hasInput: boolean;
  readonly joinedBy: string;
}

interface CommandList {
  readonly nodes: ShellNode[];
  /** The whole list is fed by a pipe: ... | ( ... ) */
  readonly fed: boolean;
  heredocs: { readonly delimiter: string; readonly stripTabs: boolean }[];
  draft: CommandDraft;
}

const MAX_DEPTH = 50;
const KEYWORDS: ReadonlySet<string> = new Set([
  "!", "{", "}", "if", "then", "elif", "else", "fi", "while", "until", "do", "done", "esac",
]);
const PIPES: ReadonlySet<string> = new Set(["|", "|&"]);
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;

const BLANK = /(?:[ \t\r]|\\\n)+/uy;
const COMMENT = /#[^\n]*/uy;
const JOINER = /&&|\|\||\|&|;;|[;&|]/uy;
const REDIRECT = /\d*(?:<<<|<<-|<<|<>|<&|<(?!\()|&>>|&>|>>|>\||>&|>(?!\())/uy;
const PLAIN = /[^ \t\r\n|&;()<>'"\\$`]+/uy;
const PLAIN_IN_QUOTES = /[^"\\$`]+/uy;
const DUPLICATED_DESCRIPTOR = /^(?:\d+-?|-)$/u;

function take(scanner: Scanner, pattern: RegExp): string | null {
  pattern.lastIndex = scanner.at;
  const found = pattern.exec(scanner.text)?.[0] ?? null;
  if (found !== null) scanner.at += found.length;
  return found;
}

function fail(scanner: Scanner): void {
  scanner.failed = true;
  scanner.at = scanner.text.length;
}

/** Moves behind the next `end`, starting at the current position. */
function skipPast(scanner: Scanner, end: string, escapes: boolean): string {
  const start = scanner.at;
  while (scanner.at < scanner.text.length) {
    const char = scanner.text.charAt(scanner.at);
    if (char === end) {
      scanner.at += 1;
      return scanner.text.slice(start, scanner.at - 1);
    }
    scanner.at += escapes && char === "\\" ? 2 : 1;
  }
  fail(scanner);
  return "";
}

function skipBalanced(scanner: Scanner, open: string, close: string): void {
  let depth = 0;
  while (scanner.at < scanner.text.length) {
    const char = scanner.text.charAt(scanner.at);
    scanner.at += char === "\\" ? 2 : 1;
    if (char === open) depth += 1;
    if (char === close) depth -= 1;
    if (depth === 0) return;
  }
  fail(scanner);
}

/** At a "$". */
function skipExpansion(scanner: Scanner, inQuotes: boolean): void {
  scanner.at += 1;
  const next = scanner.text.charAt(scanner.at);
  if (next === "{") skipBalanced(scanner, "{", "}");
  else if (next === "(" && scanner.text.charAt(scanner.at + 1) === "(") skipBalanced(scanner, "(", ")");
  else if (next === "(") {
    scanner.at += 1;
    readNested(scanner, false);
  } else if (next === "'" && !inQuotes) {
    scanner.at += 1;
    skipPast(scanner, "'", true);
  }
}

/** At a "$" or a backtick. */
function readExpansion(scanner: Scanner, inQuotes: boolean): string {
  if (scanner.text.charAt(scanner.at) === "$") skipExpansion(scanner, inQuotes);
  else {
    scanner.at += 1;
    skipPast(scanner, "`", true);
  }
  return "$";
}

/** At a backslash. In double quotes the shell keeps some of them, which makes no difference for a path or an option. */
function readEscaped(scanner: Scanner): string {
  const next = scanner.text.charAt(scanner.at + 1);
  scanner.at += 2;
  return next === "\n" ? "" : next;
}

/** Behind the opening quote. */
function readDoubleQuoted(scanner: Scanner): ShellWord {
  let text = "";
  let known = true;
  while (scanner.at < scanner.text.length) {
    const char = scanner.text.charAt(scanner.at);
    if (char === "\"") {
      scanner.at += 1;
      return { text, known };
    }
    if (char === "\\") text += readEscaped(scanner);
    else if (char === "$" || char === "`") {
      text += readExpansion(scanner, true);
      known = false;
    } else text += take(scanner, PLAIN_IN_QUOTES) ?? "";
  }
  fail(scanner);
  return { text, known: false };
}

/** The next piece of a word; null where the word ends. */
function readPiece(scanner: Scanner, first: boolean): ShellWord | null {
  const char = scanner.text.charAt(scanner.at);
  if (char === "'") {
    scanner.at += 1;
    return { text: skipPast(scanner, "'", false), known: true };
  }
  if (char === "\"") {
    scanner.at += 1;
    return readDoubleQuoted(scanner);
  }
  if (char === "\\") return { text: readEscaped(scanner), known: true };
  if (char === "$" || char === "`") return { text: readExpansion(scanner, false), known: false };
  if (first && (char === "<" || char === ">") && scanner.text.charAt(scanner.at + 1) === "(") {
    scanner.at += 2;
    readNested(scanner, false);
    return { text: "$", known: false };
  }
  const text = take(scanner, PLAIN);
  return text === null ? null : { text, known: !first || !/^(?:~|\{.)/u.test(text) };
}

function readWord(scanner: Scanner): ShellWord | null {
  let text = "";
  let known = true;
  let first = true;
  while (scanner.at < scanner.text.length) {
    const piece = readPiece(scanner, first);
    if (piece === null) break;
    text += piece.text;
    known &&= piece.known;
    first = false;
  }
  return first ? null : { text, known };
}

function startDraft(joinedBy: string, fed: boolean): CommandDraft {
  return { words: [], writesTo: [], readsFrom: [], hasInput: fed || PIPES.has(joinedBy), joinedBy };
}

function isEmpty({ words, writesTo, readsFrom }: CommandDraft): boolean {
  return words.length + writesTo.length + readsFrom.length === 0;
}

function finishCommand(list: CommandList, joiner: string): void {
  const { joinedBy, words, ...rest } = list.draft;
  const start = words.findIndex(({ text }) => !KEYWORDS.has(text) && !ASSIGNMENT.test(text));
  const command: SimpleCommand = {
    kind: "command", ...rest, words: start === -1 ? [] : words.slice(start), afterOr: joinedBy === "||",
    isolated: joiner === "&" || PIPES.has(joiner) || PIPES.has(joinedBy),
  };
  if (command.words.length > 0 || !isEmpty({ ...list.draft, words: [] })) list.nodes.push(command);
  list.draft = startDraft(joiner, list.fed);
}

function readHeredocBodies(scanner: Scanner, heredocs: CommandList["heredocs"]): void {
  for (const { delimiter, stripTabs } of heredocs) {
    let line: string | null = null;
    while (line !== delimiter && scanner.at < scanner.text.length) {
      const end = scanner.text.indexOf("\n", scanner.at);
      const raw = scanner.text.slice(scanner.at, end === -1 ? undefined : end);
      line = stripTabs ? raw.replace(/^\t+/u, "") : raw;
      scanner.at = end === -1 ? scanner.text.length : end + 1;
    }
  }
}

function readLineEnd(scanner: Scanner, list: CommandList): void {
  scanner.at += 1;
  // A line may end right after a pipe or && and go on in the next one.
  if (!isEmpty(list.draft)) finishCommand(list, ";");
  const { heredocs } = list;
  list.heredocs = [];
  readHeredocBodies(scanner, heredocs);
}

function readRedirect(scanner: Scanner, list: CommandList, found: string): void {
  take(scanner, BLANK);
  const target = readWord(scanner);
  const operator = found.replace(/^\d+/u, "");
  if (target === null) fail(scanner);
  else if (operator === "<") list.draft.readsFrom.push(target);
  else if (operator.startsWith("<") && operator !== "<>") {
    list.draft.hasInput = true;
    if (operator === "<<" || operator === "<<-") list.heredocs.push({ delimiter: target.text, stripTabs: operator === "<<-" });
  } else if (operator !== ">&" || !DUPLICATED_DESCRIPTOR.test(target.text)) list.draft.writesTo.push(target);
}

function readSubshell(scanner: Scanner, list: CommandList): void {
  if (list.draft.words.length > 0 || scanner.text.charAt(scanner.at + 1) === "(") fail(scanner);
  else {
    scanner.at += 1;
    list.nodes.push({ kind: "subshell", nodes: readNested(scanner, list.draft.hasInput) });
    list.draft = startDraft(";", list.fed);
  }
}

function readToken(scanner: Scanner, list: CommandList): void {
  const redirect = take(scanner, REDIRECT);
  if (redirect !== null) {
    readRedirect(scanner, list, redirect);
    return;
  }
  const joiner = take(scanner, JOINER);
  if (joiner !== null) {
    finishCommand(list, joiner);
    return;
  }
  const start = scanner.at;
  const word = readWord(scanner);
  // Quoted it is an ordinary word.
  if (word === null || scanner.text.slice(start, scanner.at) === "[[") fail(scanner);
  else list.draft.words.push(word);
}

function readStep(scanner: Scanner, list: CommandList): void {
  if (take(scanner, BLANK) !== null || take(scanner, COMMENT) !== null) return;
  const char = scanner.text.charAt(scanner.at);
  if (char === "\n") readLineEnd(scanner, list);
  else if (char === "(") readSubshell(scanner, list);
  else readToken(scanner, list);
}

function readList(scanner: Scanner, nested: boolean, fed: boolean): readonly ShellNode[] {
  const list: CommandList = { nodes: [], fed, heredocs: [], draft: startDraft(";", fed) };
  while (scanner.at < scanner.text.length) {
    if (scanner.text.charAt(scanner.at) === ")") {
      // A heredoc that is still open here has its body behind the parenthesis.
      if (!nested || list.heredocs.length > 0) break;
      scanner.at += 1;
      finishCommand(list, ";");
      return list.nodes;
    }
    readStep(scanner, list);
  }
  if (nested || scanner.at < scanner.text.length) fail(scanner);
  finishCommand(list, ";");
  return list.nodes;
}

/** Behind an opening parenthesis; moves behind the closing one. */
function readNested(scanner: Scanner, fed: boolean): readonly ShellNode[] {
  if (scanner.depth >= MAX_DEPTH) {
    fail(scanner);
    return [];
  }
  scanner.depth += 1;
  const nodes = readList(scanner, true, fed);
  scanner.depth -= 1;
  return nodes;
}

/** Null when the line cannot be read. */
export function parseShellCommand(text: string): readonly ShellNode[] | null {
  const scanner: Scanner = { text, at: 0, depth: 0, failed: false };
  const nodes = readList(scanner, false, false);
  return scanner.failed ? null : nodes;
}

export interface CommandArguments {
  /** By letter or long name; the text is empty when the option has no value. */
  readonly options: ReadonlyMap<string, ShellWord>;
  readonly operands: readonly ShellWord[];
}

/** Records the options of one word and gives back the one whose value is the next word. */
function readOption({ text, known }: ShellWord, valued: string, options: Map<string, ShellWord>): string | null {
  const names = valued.split(" ");
  if (text.startsWith("--")) {
    const [name = "", ...value] = text.slice(2).split("=");
    options.set(name, { text: value.join("="), known });
    return value.length === 0 && names.includes(name) ? name : null;
  }
  for (let at = 1; at < text.length; at += 1) {
    const letter = text.charAt(at);
    const value = text.slice(at + 1);
    const takesNext = names.includes(letter);
    options.set(letter, { text: "", known });
    if (takesNext || names.includes(`${letter}=`)) {
      options.set(letter, { text: value, known });
      return takesNext && value === "" ? letter : null;
    }
  }
  return null;
}

/** `valued`: options that take a value, separated by spaces; "i=" is one whose value is always attached. */
export function readArguments(words: readonly ShellWord[], valued: string): CommandArguments {
  const end = words.findIndex(({ text }) => text === "--");
  const options = new Map<string, ShellWord>();
  const operands: ShellWord[] = [];
  let waiting: string | null = null;
  for (const word of end === -1 ? words : words.slice(0, end)) {
    if (waiting !== null) {
      options.set(waiting, word);
      waiting = null;
    } else if (!word.text.startsWith("-")) operands.push(word);
    else waiting = readOption(word, valued, options);
  }
  return { options, operands: end === -1 ? operands : operands.concat(words.slice(end + 1)) };
}
