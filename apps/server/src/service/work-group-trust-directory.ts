import { LOCAL_MACHINE_CODE, type MachineCode } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { awaitProjectResolution } from "./board-project-resolver.ts";
import type { StartupStop } from "./work-group-launch-failure.ts";
import { buildExecParams } from "./work-group-worktree-helpers.ts";

/** Short, so that a slow machine cannot use up the time the program has to get past its dialog. */
const PATH_TIMEOUT_SECONDS = 10;
const PROJECT_TIMEOUT_MS = PATH_TIMEOUT_SECONDS * 1_000;
const MAIN_REPO_SCRIPT =
  'common=$(LC_ALL=C git -C "$1" rev-parse --path-format=absolute --git-common-dir) && repo=${common%/.git} && cd -- "${repo:-/}" && pwd -P';

/** Where a program was started. */
export interface LaunchPlace {
  readonly cwd: string;
  /** The name herdr-core knows the machine by; `m1` is the master itself. */
  readonly machine: string;
  readonly machineCode?: MachineCode;
  readonly projectId?: string;
  readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
}

function covers(parent: string, child: string): boolean {
  if (!parent.startsWith("/")) return false;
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

function resolveLaunchMachineCode(place: LaunchPlace): MachineCode | null {
  if (place.machine === LOCAL_MACHINE_CODE) return place.machineCode ?? LOCAL_MACHINE_CODE;
  return place.machineCode !== undefined && place.machineCode !== LOCAL_MACHINE_CODE ? place.machineCode : null;
}

async function resolveRepoProject(
  resolver: Pick<ProjectResolverPort, "resolveProject">,
  place: LaunchPlace,
  repoPath: string,
): Promise<{ readonly ok: true; readonly kind: string; readonly id: string } | { readonly ok: false; readonly reason: "resolve_failed" }> {
  const machineCode = resolveLaunchMachineCode(place);
  if (machineCode === null) return { ok: false, reason: "resolve_failed" };
  try {
    const resolved = await awaitProjectResolution(
      resolver,
      {
        machineCode,
        hcMachineName: place.machine === LOCAL_MACHINE_CODE ? null : place.machine,
        cwd: repoPath,
        machineConnected: true,
      },
      PROJECT_TIMEOUT_MS,
    );
    return { ok: true, kind: resolved.kind, id: resolved.id };
  } catch {
    return { ok: false, reason: "resolve_failed" };
  }
}

async function judgeRepoProject(place: LaunchPlace, repoPath: string): Promise<StartupStop | null> {
  if (place.projectId === undefined || place.projectResolver === undefined) return "trust_worktree";
  const resolved = await resolveRepoProject(place.projectResolver, place, repoPath);
  if (!resolved.ok || resolved.kind === "other" || resolved.kind === "resolving") return "trust_worktree";
  return resolved.id === place.projectId ? null : "trust_other_project";
}

async function judgeWorktreeTrust(
  client: Pick<HerdrClientPort, "execOnMachine">,
  place: LaunchPlace,
  shown: string,
  openedFrom: string,
  realCwd: string,
  homePath: string,
): Promise<StartupStop | null> {
  if (!openedFrom.startsWith("/")) return "trust_unverified";
  if (covers(shown, homePath) || covers(openedFrom, homePath)) return "trust_home";
  if (openedFrom !== realCwd) return "trust_other_directory";
  const repoRes = await askPath(client, place.machine, ["sh", "-c", MAIN_REPO_SCRIPT, "sh", realCwd]);
  if (!repoRes.ok) return "trust_unverified";
  if (covers(repoRes.path, homePath)) return "trust_home";
  if (shown !== repoRes.path) return "trust_other_directory";
  return judgeRepoProject(place, repoRes.path);
}

/** Null when confirming the dialog trusts only what this launch allows; otherwise, or when not certain, why not. */
export async function judgeTrustDirectory(
  client: Pick<HerdrClientPort, "execOnMachine">,
  place: LaunchPlace,
  dialog: { readonly shownDirectory: string | null; readonly openedFromDirectory: string | null },
): Promise<StartupStop | null> {
  const { shownDirectory: shown, openedFromDirectory: openedFrom } = dialog;
  if (shown === null || !place.cwd.startsWith("/")) return "trust_unverified";
  const cwdRes = await askPath(client, place.machine, ["sh", "-c", 'cd -- "$1" && pwd -P', "sh", place.cwd]);
  const homeRes = await askPath(client, place.machine, ["sh", "-c", "cd && pwd -P"]);
  if (!cwdRes.ok || !homeRes.ok) return "trust_unverified";
  if (openedFrom !== null) {
    return judgeWorktreeTrust(client, place, shown, openedFrom, cwdRes.path, homeRes.path);
  }
  if (covers(shown, homeRes.path)) return "trust_home";
  if (shown === cwdRes.path) return null;
  return covers(shown, cwdRes.path) ? "trust_parent_directory" : "trust_other_directory";
}
