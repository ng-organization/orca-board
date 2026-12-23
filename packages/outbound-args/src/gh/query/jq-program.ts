/** The words of the jq language that only work on the data given to it. */
const JQ_WORDS: ReadonlySet<string> = new Set([
  ..."and or not as reduce foreach try catch def null true false empty error".split(" "),
  ..."select map map_values length keys keys_unsorted has in to_entries from_entries with_entries".split(" "),
  ..."sort sort_by group_by unique unique_by min max min_by max_by add any all range flatten reverse".split(" "),
  ..."join split test match capture scan sub gsub ascii_downcase ascii_upcase startswith endswith".split(" "),
  ..."ltrimstr rtrimstr contains inside index rindex indices explode implode tostring tonumber type".split(" "),
  ..."first last nth limit until while recurse paths path del delpaths getpath setpath values nulls".split(" "),
  ..."strings numbers arrays objects booleans scalars iterables fromjson tojson floor ceil round".split(" "),
  ..."if then elif else end now todate fromdate strftime strptime mktime gmtime input inputs isvalid transpose".split(" "),
]);

/** Numbers and the marks of the language; `#` starts text that would have to be read differently. */
const JQ_MARK = /^(?:\d+|[.,:;|()[\]{}?+*/%=<>!-])$/u;
/** Brackets and `if` that are open at once, and the words that nest without a closing one. */
const MAX_DEPTH = 50;

/** Words that name a field in `{…}`: `name: value`, or just `name`. What follows a colon is a value. */
function isObjectKey(tokens: readonly string[], index: number, opened: string | undefined): boolean {
  if (opened !== "{" || !/^[A-Za-z_]/u.test(tokens[index] ?? "")) return false;
  return /^[{,]$/u.test(tokens[index - 1] ?? "") && /^[:,}]$/u.test(tokens[index + 1] ?? "");
}

/** Leaves out the text of strings but keeps the programs inside their `\(…)`; null when something is not closed. */
function withoutStrings(program: string): string | null {
  const opened: ("bracket" | "string")[] = [];
  let code = "";
  let inString = false;
  for (const [piece] of program.matchAll(/\\\(|\\[^]|[^"()\\]+|["()\\]/gu)) {
    if (piece === '"') {
      inString = !inString;
      code += " 0 ";
    } else if (piece === (inString ? "\\(" : "(")) {
      opened.push(inString ? "string" : "bracket");
      inString = false;
      code += "(";
    } else if (!inString && piece === ")") {
      inString = opened.pop() === "string";
      code += ")";
    } else if (!inString) code += piece;
  }
  return inString || opened.length > 0 ? null : code;
}

/**
 * Whether a jq program only uses words from the list; `env`, `$ENV`, `include` and whatever
 * jq may add later are not on it. Fields, keys, variables and plain strings are not words.
 */
export function isHarmlessJqProgram(program: string): boolean {
  const code = withoutStrings(program)?.replaceAll(/(?<!\.)\.[A-Za-z_]\w*|\$(?!__)[a-z_]\w*|@[a-z]\w*/gu, " 0 ");
  const tokens = code?.match(/\$?[A-Za-z_]\w*|\d+|[^\s\w]/gu) ?? [];
  const opened: string[] = [];
  let unclosed = 0;
  return code !== undefined && tokens.every((token, index) => {
    if (isObjectKey(tokens, index, opened.at(-1))) return true;
    // Between `if` and `end` a comma does not separate the fields of an object.
    if (/^(?:[{[(]|if)$/u.test(token)) opened.push(token);
    if (/^(?:[}\])]|end)$/u.test(token)) opened.pop();
    if (/^(?:try|def|elif|as|-)$/u.test(token)) unclosed += 1;
    if (opened.length + unclosed > MAX_DEPTH) return false;
    return JQ_MARK.test(token) || JQ_WORDS.has(token);
  });
}
