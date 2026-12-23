import { posix } from "node:path";
import type { ShellNode, ShellWord, SimpleCommand } from "./shell-command.ts";

export interface ProjectLayout {
  /** The project and all its worktrees: absolute, links resolved, no slash at the end. */
  readonly projectDirs: readonly string[];
  /** Follows symbolic links of an absolute path without "." and "..", which need not exist. */
  readonly resolveLinks: (path: string) => string;
}

/** Null when it cannot be told. */
export type Directory = string | null;

/** "code" is everything of the project that is not a document. */
export type Place = "code" | "document" | "outside_project" | "unknown";

export interface LocatedCommand extends SimpleCommand {
  readonly cwd: Directory;
}

export const CURRENT_DIRECTORY: ShellWord = { text: ".", known: true };

/** No system opens a longer path. Without a limit a long row of `cd a;` would keep a longer path for every command. */
const MAX_PATH_LENGTH = 4096;

export function enterDirectory(cwd: Directory, target: ShellWord): Directory {
  if (!target.known || target.text === "" || target.text.length > MAX_PATH_LENGTH) return null;
  if (cwd === null && !posix.isAbsolute(target.text)) return null;
  const path = posix.resolve(cwd ?? "/", target.text);
  return path.length > MAX_PATH_LENGTH ? null : path;
}

/** The innermost one, because a worktree can lie inside the project. */
function projectDirOf(path: string, { projectDirs }: ProjectLayout): string | null {
  return projectDirs
    .filter((dir) => path === dir || path.startsWith(`${dir}/`))
    .reduce<string | null>((best, dir) => best === null || dir.length > best.length ? dir : best, null);
}

export function placeOf(target: ShellWord, cwd: Directory, layout: ProjectLayout): Place {
  const absolute = enterDirectory(cwd, target);
  if (absolute === null) return "unknown";
  const path = layout.resolveLinks(absolute);
  const projectDir = projectDirOf(path, layout);
  if (projectDir === null) return "outside_project";
  const inside = path.slice(projectDir.length + 1);
  return inside === "docs" || inside.startsWith("docs/") || inside.endsWith(".md") ? "document" : "code";
}

/** Where git counts the path of <rev>:<path> from. Outside the project it does not matter how far up that is. */
export function repositoryTop(cwd: Directory, layout: ProjectLayout): Directory {
  if (cwd === null) return null;
  const path = layout.resolveLinks(cwd);
  return projectDirOf(path, layout) ?? path;
}

/** Programs that can leave the shell in a directory that is not written in the line. */
const HIDDEN_DIRECTORY_CHANGES: ReadonlySet<string> = new Set([
  "pushd", "popd", "eval", "source", ".", "builtin", "command",
]);

function directoryAfter({ words, isolated, afterOr }: SimpleCommand, cwd: Directory): Directory {
  const [program, ...args] = words;
  if (program === undefined) return cwd;
  if (HIDDEN_DIRECTORY_CHANGES.has(program.text)) return null;
  if (program.text !== "cd") return cwd;
  const targets = args.filter(({ text }) => !/^-(?:-|[LPe@]+)$/u.test(text));
  const [target] = targets;
  // `cd -` and a bare cd go where only the shell knows; one that may not run or does not last is not followed either.
  if (target === undefined || targets.length > 1 || target.text === "-" || isolated || afterOr) return null;
  return enterDirectory(cwd, target);
}

/** Every command with the directory it runs in. */
export function locateCommands(nodes: readonly ShellNode[], start: Directory): readonly LocatedCommand[] {
  const located: LocatedCommand[] = [];
  let cwd = start;
  let afterChange = false;
  for (const node of nodes) {
    if (node.kind === "subshell") {
      for (const command of locateCommands(node.nodes, cwd)) located.push(command);
      afterChange = false;
      continue;
    }
    // Behind `cd somewhere ||` the cd has failed.
    located.push({ ...node, cwd: node.afterOr && afterChange ? null : cwd });
    afterChange = node.words[0]?.text === "cd";
    cwd = directoryAfter(node, cwd);
  }
  return located;
}
