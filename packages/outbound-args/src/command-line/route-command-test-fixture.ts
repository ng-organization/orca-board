import { isSingleOrcaCommand, routeCommand } from "./route-command.ts";

const WORK_DIR = "/work/repo";
export const OTHER_WORKTREE = "/work/repo-wt/b";

export type Route = "deny" | "ask" | "outside" | "sandbox";
export type PushAnswer = "allow" | "ask" | "deny";

/** 一行用例：命令，为什么该这么判。 */
export type CommandRow = readonly [command: string, why: string];

export interface RouteSetup {
  readonly cwd?: string;
  readonly allowedDirs?: readonly string[];
  readonly remoteNames?: readonly string[];
  readonly judgePush?: (argv: readonly string[]) => PushAnswer;
}

export interface RoutedCommand {
  readonly route: Route;
  readonly reason: string;
  readonly needsHint: boolean;
}

const ROUTES: readonly Route[] = ["deny", "ask", "outside", "sandbox"];

function call(target: unknown, input: unknown): unknown {
  if (typeof target !== "function") throw new Error("the function under test does not exist");
  const answer: unknown = Reflect.apply(target, undefined, [input]);
  return answer;
}

/** 判一条命令，顺带核对答复的样子。没给推送判断的，一问到推送就回「拒」，好露出来。 */
export function routeOf(command: string, setup: RouteSetup = {}): RoutedCommand {
  const answer = call(routeCommand, {
    command,
    cwd: setup.cwd ?? WORK_DIR,
    allowedDirs: setup.allowedDirs ?? [WORK_DIR, OTHER_WORKTREE],
    remoteNames: setup.remoteNames ?? ["origin"],
    judgePush: setup.judgePush ?? ((): PushAnswer => "deny"),
  });
  if (typeof answer !== "object" || answer === null) throw new Error("the answer is not an object");
  const given: unknown = Reflect.get(answer, "route");
  const reason: unknown = Reflect.get(answer, "reason");
  const needsHint: unknown = Reflect.get(answer, "needsHint");
  const route = ROUTES.find((known) => known === given);
  if (route === undefined || typeof reason !== "string" || typeof needsHint !== "boolean") {
    throw new Error(`the answer has an unexpected shape: ${JSON.stringify(answer)}`);
  }
  return { route, reason, needsHint };
}

/** 整张表一起判，只列出判错的行；全对就是空的。 */
export function wrongRoutes(
  allowed: Route | readonly Route[],
  rows: readonly CommandRow[],
  setup: RouteSetup = {},
): string[] {
  return rows.flatMap(([command, why]) => {
    const { route } = routeOf(command, setup);
    return [allowed].flat().includes(route) ? [] : [`${route}｜${why}｜${command}`];
  });
}

/** 「要不要附提示」整张表一起判，只列出判错的行。 */
export function wrongHints(expected: boolean, rows: readonly CommandRow[], setup: RouteSetup = {}): string[] {
  return rows.flatMap(([command, why]) =>
    routeOf(command, setup).needsHint === expected ? [] : [`${why}｜${command}`],
  );
}

export function isSingleOrca(command: string): boolean {
  const answer = call(isSingleOrcaCommand, command);
  if (typeof answer !== "boolean") throw new Error("the answer is not a boolean");
  return answer;
}
