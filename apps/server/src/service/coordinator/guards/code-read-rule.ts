import {
  CURRENT_DIRECTORY, enterDirectory, placeOf, repositoryTop, type Directory, type LocatedCommand, type Place, type ProjectLayout,
} from "./project-paths.ts";
import { ASSIGNMENT, readArguments, type ShellWord } from "./shell-command.ts";

interface Reader {
  /** Options with a value, see readArguments. */
  readonly valued: string;
  /** The options that give the script or pattern; without one of them it is the first operand. */
  readonly scriptOptions?: readonly string[];
}

const READERS: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ["cat", { valued: "" }],
  ["head", { valued: "n c lines bytes" }],
  ["tail", { valued: "n c s lines bytes sleep-interval pid" }],
  ["less", { valued: "b h j k o O p P t T x y z" }],
  ["nl", { valued: "b d f h i l n s v w" }],
  ["sed", { valued: "e f expression file", scriptOptions: ["e", "f", "expression", "file"] }],
  ["awk", { valued: "F v f e i field-separator assign file source include", scriptOptions: ["f", "e", "file", "source"] }],
  ["grep", {
    valued: "e f A B C m d D regexp file after-context before-context context max-count include exclude exclude-dir",
    scriptOptions: ["e", "f", "regexp", "file"],
  }],
  ["rg", {
    valued: "e f g t T A B C m j M r d E regexp file glob iglob type type-not after-context before-context context max-count "
      + "threads max-columns replace max-depth encoding sort sortr pre pre-glob engine max-filesize ignore-file color colors",
    scriptOptions: ["e", "f", "regexp", "file", "files"],
  }],
]);

type Options = ReadonlyMap<string, ShellWord>;

function hasAny(options: Options, names: readonly string[]): boolean {
  return names.some((name) => options.has(name));
}

function searchesDirectories(program: string, options: Options): boolean {
  return program === "rg" || program === "grep" && hasAny(options, ["r", "R", "recursive", "dereference-recursive"]);
}

/** Only sed -n picks lines to read; any other sed is not on the list. */
function isOtherSed(program: string, options: Options): boolean {
  return program === "sed" && (!hasAny(options, ["n", "quiet", "silent"]) || hasAny(options, ["i", "in-place"]));
}

function filesOfReader(program: string, { valued, scriptOptions }: Reader, command: LocatedCommand): readonly ShellWord[] | null {
  const { options, operands } = readArguments(command.words.slice(1), valued);
  if (isOtherSed(program, options)) return null;
  const scripts = scriptOptions === undefined || hasAny(options, scriptOptions) ? 0 : 1;
  const named = operands.slice(scripts).filter(({ text }) => {
    if (program === "awk") return !ASSIGNMENT.test(text);
    return program !== "less" || !text.startsWith("+");
  });
  const files = [...named, ...command.readsFrom];
  const searchesHere = files.length === 0 && !command.hasInput && operands.length >= scripts && searchesDirectories(program, options);
  return searchesHere ? [CURRENT_DIRECTORY] : files;
}

interface GitCall {
  readonly subcommand: string;
  readonly args: readonly ShellWord[];
  readonly cwd: Directory;
}

const GIT_OPTIONS_ELSEWHERE = /^--(?:git-dir|work-tree|namespace)(?:=|$)/u;

function readGitCall(words: readonly ShellWord[], start: Directory): GitCall | null {
  let cwd = start;
  let elsewhere = false;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at];
    if (word === undefined) break;
    if (!word.text.startsWith("-")) return { subcommand: word.text, args: words.slice(at + 1), cwd: elsewhere ? null : cwd };
    if (word.text === "-C") cwd = enterDirectory(cwd, words[at + 1] ?? CURRENT_DIRECTORY);
    elsewhere ||= GIT_OPTIONS_ELSEWHERE.test(word.text);
    if (/^(?:-[Cc]|--git-dir|--work-tree|--namespace)$/u.test(word.text)) at += 1;
  }
  return null;
}

/** The part after the colon of <rev>:<path>, `:<path>` and `:<stage>:<path>`; null when the word has none. */
function pathInRevision({ text, known }: ShellWord): ShellWord | null {
  // :/<text> searches the commit messages.
  const found = text.startsWith("-") || text.startsWith(":/") ? null : /^(?::[0-3]:|[^:]*:)(.*)$/su.exec(text);
  const path = found?.[1];
  if (path === undefined) return null;
  return { text: path === "" ? "." : path, known: known || !path.includes("$") };
}

function gitPlaces({ subcommand, args, cwd }: GitCall, layout: ProjectLayout): readonly Place[] | null {
  const { options, operands } = readArguments(args, "S G L O n C= M= U=");
  const reads = ["show", "diff", "blame", "grep"].includes(subcommand)
    || subcommand === "log" && hasAny(options, ["p", "u", "patch"]);
  if (!reads) return null;
  const here = (paths: readonly ShellWord[]): readonly Place[] =>
    (paths.length === 0 ? [CURRENT_DIRECTORY] : paths).map((path) => placeOf(path, cwd, layout));
  const dashes = args.findIndex(({ text }) => text === "--");
  // A path that starts with a colon only narrows down the others: ':!docs'
  if (dashes !== -1) return here(args.slice(dashes + 1).filter(({ text }) => !text.startsWith(":")));
  if (subcommand === "blame") return here(operands.slice(-1));
  const inRevisions = subcommand === "show" || subcommand === "diff"
    ? args.map(pathInRevision).filter((path) => path !== null)
    : [];
  if (inRevisions.length === 0) return here([]);
  const top = repositoryTop(cwd, layout);
  return inRevisions.map((path) => placeOf(path, /^\.\.?(?:\/|$)/u.test(path.text) ? cwd : top, layout));
}

/** gh pr diff and the contents of a file; every other gh reads no code. */
function ghPlaces(args: readonly ShellWord[]): readonly Place[] {
  const { operands } = readArguments(args, "R X H f F q t p repo method header field raw-field jq template input hostname cache preview");
  const [area, target] = operands;
  if (area?.text === "pr" && target?.text === "diff") return ["code"];
  const file = area?.text === "api" ? /\/contents(?:\/([^?]*))?(?:\?|$)/u.exec(target?.text ?? "") : null;
  if (file === null) return [];
  return [/^docs(?:\/|$)|\.md$/u.test(file[1] ?? "") ? "document" : "code"];
}

/** What a command reads; null when it is not one of the programs known to read code or known to read none. */
export function readPlaces(program: string, command: LocatedCommand, layout: ProjectLayout): readonly Place[] | null {
  if (program === "gh") return ghPlaces(command.words.slice(1));
  if (program === "git") {
    const call = readGitCall(command.words, command.cwd);
    return call === null ? null : gitPlaces(call, layout);
  }
  const reader = READERS.get(program);
  const files = reader === undefined ? null : filesOfReader(program, reader, command);
  return files === null ? null : files.map((file) => placeOf(file, command.cwd, layout));
}
