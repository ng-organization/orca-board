import { isHarmlessJqProgram } from "../gh/query/jq-program.ts";

interface Filter {
  /** Single-letter options without a value. */
  readonly flags: string;
  /** Single-letter options with a value, and what the value may be. */
  readonly values?: Readonly<Record<string, RegExp>>;
  /** What may stand behind the options; without it nothing may, because it would be a file. */
  readonly acceptsWords?: (words: readonly string[], options: ReadonlySet<string>) => boolean;
}

const ANYTHING = /^/u;
const NUMBER = /^\d+$/u;
const COLUMNS = /^[\d,-]+$/u;

/** Options that read or write a file, search a directory or start a program are left out, and so are all long ones. */
const FILTERS: ReadonlyMap<string, Filter> = new Map<string, Filter>([
  ["head", { flags: "", values: { n: /^-?\d+$/u, c: /^-?\d+$/u } }],
  ["tail", { flags: "", values: { n: /^[+-]?\d+$/u, c: /^[+-]?\d+$/u } }],
  ["wc", { flags: "clmw" }],
  ["sort", { flags: "bdfghinrsuV", values: { k: /^[\d.,bdfghinrV]+$/u, t: ANYTHING } }],
  ["uniq", { flags: "cdiu" }],
  ["cut", { flags: "s", values: { b: COLUMNS, c: COLUMNS, d: ANYTHING, f: COLUMNS } }],
  ["tr", { flags: "Ccds", acceptsWords: (words) => words.length <= 2 }],
  ["grep", {
    flags: "EFPchinoqvwx",
    values: { e: ANYTHING, A: NUMBER, B: NUMBER, C: NUMBER, m: NUMBER },
    acceptsWords: (words, options) => words.length === (options.has("e") ? 0 : 1),
  }],
  ["jq", {
    flags: "MSacejnrs",
    acceptsWords: ([program, ...files]) => program !== undefined && files.length === 0 && isHarmlessJqProgram(program),
  }],
]);

/** Reads `-n`, `-rn`, `-n5` or `-n 5`; returns how many arguments that were, or null when something is not listed. */
function readOptions(text: string, next: string | undefined, filter: Filter, seen: Set<string>): 1 | 2 | null {
  for (let index = 1; index < text.length; index += 1) {
    const letter = text.charAt(index);
    seen.add(letter);
    const shape = filter.values?.[letter];
    if (shape !== undefined) {
      const attached = text.slice(index + 1);
      const value = attached === "" ? next : attached;
      if (value === undefined || !shape.test(value)) return null;
      return attached === "" ? 2 : 1;
    }
    if (!filter.flags.includes(letter)) return null;
  }
  return 1;
}

function isOption(text: string): boolean {
  return text.startsWith("-") && text !== "-";
}

/** Whether the program only works on what the pipe gives it. */
export function isPipeFilter([name = "", ...args]: readonly string[]): boolean {
  const filter = FILTERS.get(name);
  if (filter === undefined) return false;
  const seen = new Set<string>();
  let index = 0;
  for (let text = args[0]; text !== undefined && isOption(text); text = args[index]) {
    const isLineCount = (name === "head" || name === "tail") && /^-\d+$/u.test(text);
    const taken = isLineCount ? 1 : readOptions(text, args[index + 1], filter, seen);
    if (taken === null) return false;
    index += taken;
  }
  const words = args.slice(index);
  // Some versions still read an option behind the first word, others take it for a file.
  if (words.some(isOption)) return false;
  return filter.acceptsWords?.(words, seen) ?? words.length === 0;
}
