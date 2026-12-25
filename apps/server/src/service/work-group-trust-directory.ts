import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { StartupStop } from "./work-group-launch-failure.ts";
import { buildExecParams } from "./work-group-worktree-helpers.ts";

/** Short, so that a slow machine cannot use up the time the program has to get past its dialog. */
const PATH_TIMEOUT_SECONDS = 10;

/** Where a program was started. */
export interface LaunchPlace {
  readonly cwd: string;
  /** The name herdr-core knows the machine by; `m1` is the master itself. */
  readonly machine: string;
}

function covers(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/** One absolute path answered by a command on that machine; reasoned failure when it cannot be had for certain. */
async function askPath(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  argv: readonly string[],
): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: "invalid_output" | "exec_failed" }> {
  try {
    const res = await client.execOnMachine(buildExecParams(machine, argv, PATH_TIMEOUT_SECONDS));
    const path = res.stdout.toString("utf8").replace(/\n$/u, "");
    return res.code === 0 && !res.timed_out && path.startsWith("/") && !path.includes("\n")
      ? { ok: true, path }
      : { ok: false, reason: "invalid_output" };
  } catch {
    return { ok: false, reason: "exec_failed" };
  }
}

/** Null when confirming the dialog trusts exactly the directory of this launch; otherwise, or when not certain, why not. */
export async function judgeTrustDirectory(
  client: Pick<HerdrClientPort, "execOnMachine">,
  place: LaunchPlace,
  dialog: { readonly shownDirectory: string | null; readonly openedFromDirectory: string | null },
): Promise<StartupStop | null> {
  const { shownDirectory: shown, openedFromDirectory: openedFrom } = dialog;
  if (openedFrom !== null) return "trust_worktree";
  if (shown === null || !place.cwd.startsWith("/")) return "trust_unverified";
  const cwdRes = await askPath(client, place.machine, ["sh", "-c", 'cd -- "$1" && pwd -P', "sh", place.cwd]);
  const homeRes = await askPath(client, place.machine, ["sh", "-c", "cd && pwd -P"]);
  if (!cwdRes.ok || !homeRes.ok) return "trust_unverified";
  if (covers(shown, homeRes.path)) return "trust_home";
  if (shown === cwdRes.path) return null;
  return covers(shown, cwdRes.path) ? "trust_parent_directory" : "trust_other_directory";
}
