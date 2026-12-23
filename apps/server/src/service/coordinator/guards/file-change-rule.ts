import { placeOf, type LocatedCommand, type Place, type ProjectLayout } from "./project-paths.ts";
import { readArguments, type CommandArguments, type ShellWord } from "./shell-command.ts";

const UNTOLD_TARGET: ShellWord = { text: "", known: false };

function copyDestination({ options, operands }: CommandArguments): readonly ShellWord[] {
  const directory = options.get("t") ?? options.get("target-directory");
  const last = operands.length > 1 ? operands.at(-1) : undefined;
  return [directory ?? last ?? UNTOLD_TARGET];
}

function movedFiles({ options, operands }: CommandArguments): readonly ShellWord[] {
  const directory = options.get("t") ?? options.get("target-directory");
  return directory === undefined ? operands : [directory, ...operands];
}

/** sed and perl; null when they do not edit in place. */
function filesEditedInPlace({ options, operands }: CommandArguments): readonly ShellWord[] | null {
  const suffix = options.get("i") ?? options.get("in-place");
  if (suffix === undefined) return null;
  const scripts = ["e", "E", "f", "expression", "file"].some((name) => options.has(name)) ? 0 : 1;
  const [first] = operands;
  // The sed of macOS takes the suffix as a word of its own: sed -i '' 's/a/b/' file
  const separateSuffix = suffix.text === "" && first !== undefined
    && (first.text === "" || /^\.\w*$/u.test(first.text) && operands.length > scripts + 1);
  return operands.slice(scripts + (separateSuffix ? 1 : 0));
}

/** The files a program changes; null when it is not one of those that change files. */
function changedFiles(program: string, args: readonly ShellWord[]): readonly ShellWord[] | null {
  switch (program) {
    case "rm": return readArguments(args, "").operands;
    case "tee": return readArguments(args, "").operands;
    case "cp": return copyDestination(readArguments(args, "t S target-directory suffix"));
    case "mv": return movedFiles(readArguments(args, "t S target-directory suffix"));
    case "sed": return filesEditedInPlace(readArguments(args, "e f i= expression file"));
    case "perl": return filesEditedInPlace(readArguments(args, "e E i= I= M= m= F="));
    default: return null;
  }
}

/** Where the changes of a command land; null when it is no program that changes files and writes to none. */
export function changePlaces(program: string, command: LocatedCommand, layout: ProjectLayout): readonly Place[] | null {
  const byProgram = changedFiles(program, command.words.slice(1));
  if (byProgram === null && command.writesTo.length === 0) return null;
  return [...command.writesTo, ...byProgram ?? []].map((file) => placeOf(file, command.cwd, layout));
}
