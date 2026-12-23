/** Thrown for any shell syntax that is not modelled here, or that bash and zsh read differently. */
export class UnsupportedSyntax extends Error {}

/** The words of each program, quotes removed, joined by `|`. */
export type Pipeline = readonly (readonly string[])[];

interface Cursor {
  readonly source: string;
  position: number;
}

/** Longer than this is never ordinary work. */
export const MAX_SOURCE_LENGTH = 100_000;
const CONTROL_CHARACTER = /(?![\t\n])\p{Cc}/u;
/**
 * Single quotes and comments, where a backslash at the end of a line stays; double quotes; continued lines
 * with the operator marks next to them; any other escaped character.
 */
const KEPT_OR_ESCAPED = /('[^']*'|(?<![^ \t\n;|&])#[^\n]*)|("[^"\\]*(?:\\[^][^"\\]*)*")|([;|&<>]?)(?:\\\n)+(?=([;|&<>])?)|\\[^]/gu;
const BLANKS = /[ \t]+/uy;
/** Only used where a new word may start: in the middle of a word `#` is no comment. */
const BLANKS_AND_COMMENT = /[ \t]*(?:#[^\n]*)?/uy;
const LINES = /(?:[ \t\n]|#[^\n]*)+/uy;
/** What a word may hold outside quotes; every mark that some shell option turns into a pattern is left out. */
const PLAIN_RUN = /(?:[\w%+,./:=@-]|(?=[\u{a1}-\u{10ffff}])[\p{L}\p{M}\p{N}\p{P}\p{S}])+/uy;
const SINGLE_QUOTED = /'[^']*'/uy;
const DOUBLE_QUOTED = /"(?:[^"\\$`]|\\[^])*"/uy;
const ESCAPED = /\\[^]/uy;
/** zsh replaces `=name` by the path of a program, also behind empty quotes. Behind two or more, as in a drawn line, it finds none and stops. */
const LEADING_EQUALS = /=(?!=)/uy;
const WORD_END = /(?=[ \t\n;|]|&(?!>)|$)/uy;
const COMMAND_END = /(?=[\n;|]|&(?!>)|$)/uy;
const ERRORS_TO_OUTPUT = /2>&1(?=[ \t\n;|]|&(?!>)|$)/uy;
const REDIRECT = /(?:[12]?>>?|&>)(?![>&|!(])/uy;

/** Words that start or end a loop, a condition or a function. */
const RESERVED_WORDS: ReadonlySet<string> = new Set(
  "if then elif else fi for foreach select while until repeat do done case esac function coproc end".split(" "),
);

/**
 * Removes continued lines as zsh reads them: inside a word or next to a blank they are nothing, but next to
 * an operator mark they still keep both sides apart, so `&` and `>` do not turn into `&>`.
 */
export function joinContinuedLines(source: string): string {
  return source.replaceAll(KEPT_OR_ESCAPED, (whole, kept?: string, quoted?: string, before?: string, after?: string) => {
    if (kept !== undefined) return kept;
    if (quoted !== undefined) return quoted.replaceAll(/\\[^]/gu, (escaped) => (escaped === "\\\n" ? "" : escaped));
    if (before === undefined) return whole;
    return before === "" && after === undefined ? "" : `${before} `;
  });
}

/** Moves past the match and returns it, or returns null. */
function take(cursor: Cursor, pattern: RegExp): string | null {
  pattern.lastIndex = cursor.position;
  const text = pattern.exec(cursor.source)?.[0];
  cursor.position += text?.length ?? 0;
  return text ?? null;
}

function unescapeDoubleQuoted(quoted: string): string {
  return quoted.slice(1, -1).replaceAll(/\\([^])/gu, (whole, next: string) => ('\\$`"'.includes(next) ? next : whole));
}

/** The text of the next piece of a word, or null where no piece starts. */
function readPiece(cursor: Cursor): string | null {
  const plain = take(cursor, PLAIN_RUN);
  if (plain !== null) return plain;
  const single = take(cursor, SINGLE_QUOTED);
  if (single !== null) return single.slice(1, -1);
  const double = take(cursor, DOUBLE_QUOTED);
  if (double !== null) return unescapeDoubleQuoted(double);
  return take(cursor, ESCAPED)?.slice(1) ?? null;
}

function readWord(cursor: Cursor): string {
  const start = cursor.position;
  const pieces: string[] = [];
  let isEmpty = true;
  for (;;) {
    if (isEmpty && take(cursor, LEADING_EQUALS) !== null) throw new UnsupportedSyntax("zsh expands a leading =");
    const piece = readPiece(cursor);
    if (piece === null) break;
    isEmpty &&= piece === "";
    pieces.push(piece);
  }
  if (cursor.position === start || take(cursor, WORD_END) === null) {
    throw new UnsupportedSyntax("the command has syntax that is not supported here");
  }
  return pieces.join("");
}

/** Only errors into the output and output to nowhere; false when no redirect starts here. */
function skipRedirect(cursor: Cursor): boolean {
  if (take(cursor, ERRORS_TO_OUTPUT) !== null) return true;
  if (take(cursor, REDIRECT) === null) return false;
  take(cursor, BLANKS);
  if (readWord(cursor) !== "/dev/null") throw new UnsupportedSyntax("the command writes to a file");
  return true;
}

function readProgram(cursor: Cursor): readonly string[] {
  const words: string[] = [];
  for (;;) {
    take(cursor, BLANKS_AND_COMMENT);
    if (take(cursor, COMMAND_END) !== null) break;
    if (!skipRedirect(cursor)) words.push(readWord(cursor));
  }
  const [name] = words;
  if (name === undefined) throw new UnsupportedSyntax("a program is missing");
  if (RESERVED_WORDS.has(name)) throw new UnsupportedSyntax("the command has a loop, a condition or a function");
  return words;
}

function readPipeline(cursor: Cursor): Pipeline {
  const programs = [readProgram(cursor)];
  while (take(cursor, /\|(?!\|)/uy) !== null) {
    take(cursor, LINES);
    programs.push(readProgram(cursor));
  }
  return programs;
}

/** Splits simple programs joined by `&&`, `||`, `;`, newlines and `|`; throws `UnsupportedSyntax` for anything else. */
export function splitCommand(source: string): readonly Pipeline[] {
  if (source.length > MAX_SOURCE_LENGTH) throw new UnsupportedSyntax("the command is too long");
  if (CONTROL_CHARACTER.test(source)) throw new UnsupportedSyntax("the command has a control character");
  const cursor: Cursor = { source: joinContinuedLines(source), position: 0 };
  const pipelines: Pipeline[] = [];
  take(cursor, LINES);
  let expectsMore = cursor.position < cursor.source.length;
  while (expectsMore) {
    pipelines.push(readPipeline(cursor));
    const isJoined = take(cursor, /&&|\|\|/uy) !== null;
    if (!isJoined && take(cursor, /[\n;]|$/uy) === null) throw new UnsupportedSyntax("a program runs in the background");
    take(cursor, LINES);
    expectsMore = isJoined || cursor.position < cursor.source.length;
  }
  return pipelines;
}
