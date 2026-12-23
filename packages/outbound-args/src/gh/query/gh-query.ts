import { isHarmlessJqProgram } from "./jq-program.ts";

/** A login or one word, and a name, a branch or a date. */
const WORD = /^@?[\w][\w.-]*$/u;
const NAME = /^(?!.*:\/\/)[\w][\w ./:<>=*+-]*$/u;
const NUMBER = /^\d+$/u;
/** A number, or a branch with at most one `/`; an address and `host/owner/name` do not fit. */
const NUMBER_OR_BRANCH = /^\w[\w.-]*(?:\/[\w.-]+)?$/u;
const REPOSITORY = /^[\w-]+\/[\w.-]+$/u;
/** Text to search for; an address or `@file` does not fit. */
const QUERY = /^(?:[\p{L}\p{N}\s"':._#+=<>(),*|!?-]|\/(?!\/))*$/u;
const FIELD = /^[\w.[\]]+=(?:[\p{L}\p{N} .,:+#_-]|\/(?!\/))*$/u;
const ENDPOINT = /^\/?[\w{][\w.{}?=&%+,-]*(?:[/:][\w.{}?=&%+,-]+)*\/?$/u;
const HARMLESS_HEADER = /^Accept:[\w./+;=, -]+$/iu;
const JQ = { test: isHarmlessJqProgram };
/** Answers with a temporary token. Looked for anywhere, so that `..` in front of it does not hide it. */
const TOKEN_ENDPOINT = /copilot_internal/iu;
const API_PATH = {
  test: (text: string): boolean => {
    const decoded = text.replaceAll(/%([\da-f]{2})/giu, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));
    return ENDPOINT.test(text) && !TOKEN_ENDPOINT.test(decoded);
  },
};

/** What an option with a value may get, wherever a command takes that option. */
const VALUES: Readonly<Record<string, Pick<RegExp, "test">>> = {
  "--json": /^[\w,]+$/u, "--jq": JQ, "-q": JQ, "--repo": REPOSITORY, "-R": REPOSITORY,
  "--limit": NUMBER, "-L": NUMBER, "--interval": NUMBER, "--attempt": NUMBER, "--job": NUMBER, "-j": NUMBER,
  "--state": WORD, "-s": WORD, "--status": WORD, "--author": WORD, "-A": WORD, "--assignee": WORD, "-a": WORD,
  "--user": WORD, "-u": WORD, "--event": WORD, "-e": WORD, "--mention": WORD, "--app": WORD, "--order": WORD, "--sort": WORD,
  "--owner": WORD, "--language": WORD, "--match": WORD, "--visibility": WORD,
  "--label": NAME, "-l": NAME, "--base": NAME, "-B": NAME, "--head": NAME, "--workflow": NAME, "-w": NAME, "--branch": NAME,
  "-b": NAME, "--milestone": NAME, "--created": NAME, "--updated": NAME, "--ref": NAME, "--commit": NAME,
  "--search": QUERY, "-S": QUERY, "--method": /^GET$/iu, "-X": /^GET$/iu,
  "--field": FIELD, "-F": FIELD, "--raw-field": FIELD, "-f": FIELD, "--header": HARMLESS_HEADER, "-H": HARMLESS_HEADER,
};

interface Query {
  /** What stands alone behind the command; without a shape nothing may. */
  readonly word: Pick<RegExp, "test"> | null;
  /** Options of this command without a value. */
  readonly flags: ReadonlySet<string>;
  /** Options of this command with a value; `VALUES` has the shapes. */
  readonly values: ReadonlySet<string>;
}

function query(word: Query["word"], flags: string, values: string): Query {
  return { word, flags: new Set(flags.split(" ")), values: new Set(`--json --jq -q --repo -R ${values}`.split(" ")) };
}

const LIST = "--limit -L";
const ISSUES = `${LIST} --state -s --label -l --author -A --assignee -a --search -S --app`;
const SEARCH = query(QUERY, "--closed --merged --archived --draft", `${LIST} --state --author --assignee --owner --label --language --match --sort --order --created --updated --visibility`);
/** The queries of GitHub and the options each of them may have. What changes logins, opens a browser or writes a file is left out. */
const QUERIES: ReadonlyMap<string, Query> = new Map<string, Query>([
  // Takes no option at all: some of them show the login itself.
  ["auth:status", { word: null, flags: new Set(), values: new Set() }],
  ["cache:list", query(null, "", `${LIST} --ref --order --sort`)],
  ["gist:list", query(null, "", LIST)],
  ["gist:view", query(/^[\da-f]+$/u, "--files --raw", "")],
  ["issue:list", query(null, "", `${ISSUES} --milestone --mention`)],
  ["issue:status", query(null, "", "")],
  ["issue:view", query(NUMBER, "--comments -c", "")],
  ["label:list", query(null, "", `${LIST} --search -S --sort --order`)],
  ["pr:checks", query(NUMBER_OR_BRANCH, "--watch --fail-fast --required", "--interval")],
  ["pr:diff", query(NUMBER_OR_BRANCH, "--name-only --patch", "")],
  ["pr:list", query(null, "--draft", `${ISSUES} --base -B --head`)],
  ["pr:status", query(null, "", "")],
  ["pr:view", query(NUMBER_OR_BRANCH, "--comments -c", "")],
  ["project:list", query(null, "--closed", `${LIST} --owner`)],
  ["project:view", query(NUMBER, "", "--owner")],
  ["release:list", query(null, "", `${LIST} --order`)],
  ["release:view", query(NUMBER_OR_BRANCH, "", "")],
  ["repo:list", query(WORD, "--archived", `${LIST} --language --visibility`)],
  ["repo:view", query(REPOSITORY, "", "--branch -b")],
  ["ruleset:list", query(null, "", LIST)],
  ["ruleset:view", query(NUMBER, "", "")],
  ["run:list", query(null, "", `${LIST} --branch -b --workflow -w --user -u --event -e --status -s --commit --created`)],
  ["run:view", query(NUMBER, "--log --log-failed --exit-status", "--attempt --job -j")],
  ["run:watch", query(NUMBER, "--exit-status --compact", "--interval")],
  ["workflow:list", query(null, "", LIST)],
  ["workflow:view", query(WORD, "--yaml", "--ref")],
  ...["code", "commits", "issues", "prs", "repos"].map((name): [string, Query] => [`search:${name}`, SEARCH]),
]);
const API = query(API_PATH, "--paginate --slurp --include -i --silent", "--method -X --field -F --raw-field -f --header -H");

/** `--name=value`, `--name`, `-nvalue` or `-n`. */
function splitOption(text: string): { readonly name: string; readonly attached: string | undefined } {
  const [, name = text, attached] = /^(?:(--[^=]*)(?:=([^]*))?)$/u.exec(text) ?? /^(-[^-])([^]+)?$/u.exec(text) ?? [];
  return { name, attached };
}

/** Every argument is an option listed for this command, its value in the right shape, or a word in the shape the command takes. */
function hasOnlyListedArgs(args: readonly string[], { word, flags, values }: Query): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const text = args[index] ?? "";
    if (!text.startsWith("-")) {
      if (word?.test(text) !== true) return false;
      continue;
    }
    if (flags.has(text)) continue;
    const { name, attached } = splitOption(text);
    if (attached === undefined) index += 1;
    const value = attached ?? args[index];
    if (!values.has(name) || value === undefined || VALUES[name]?.test(value) !== true) return false;
  }
  return true;
}

/** A field turns the call into a POST unless the method is given, and `VALUES` only takes GET for it. */
function isApiRead(args: readonly string[]): boolean {
  if (!hasOnlyListedArgs(args, API)) return false;
  const hasField = args.some((text) => /^(?:-[fF]|--field|--raw-field)/u.test(text));
  return !hasField || args.some((text) => /^(?:-X|--method)/u.test(text));
}

/** Whether the arguments of `gh` are a listed query; anything else, known or not, has to be asked about. */
export function isGhQuery(args: readonly string[]): boolean {
  if (args[0] === "api") return isApiRead(args.slice(1));
  const listing = QUERIES.get(args.slice(0, 2).join(":"));
  return listing !== undefined && hasOnlyListedArgs(args.slice(2), listing);
}
