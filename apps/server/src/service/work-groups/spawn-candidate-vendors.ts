import { resolveRoleCandidates, type AiProgramEntry, type RoleEntry } from "@orca-board/contract";
import type { WorkGroupServiceError } from "../work-group-access.ts";
import type { ProgramMissingProbe } from "../work-group-model-check.ts";
import { isSideTaskRole } from "../work-group-side-role.ts";
import type { SpawnWorkGroupDeps } from "../work-group-spawn-helpers.ts";
import { collectAvailableVendors } from "../work-group-spawn-vendor.ts";

export interface UsableVendorsParams {
  readonly deps: Pick<SpawnWorkGroupDeps, "herdrClient" | "geminiPreflight">;
  /** Target devices of the role's candidates. */
  readonly machineNames: readonly string[];
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly isProgramMissing: ProgramMissingProbe;
}

type UsableVendors = { readonly ok: true; readonly vendors: readonly string[] } | WorkGroupServiceError;

/** Leaves out programs that have no model list to go by and are found to be absent. */
async function presentCliPrograms(params: UsableVendorsParams, machineName: string, roles: readonly RoleEntry[]): Promise<AiProgramEntry[]> {
  const present: AiProgramEntry[] = [];
  for (const program of params.aiPrograms.filter((entry) => entry.mode === "cli")) {
    const assumed = program.modelCheckCommand === undefined && roles.some((role) => role.aiProgram === program.id);
    if (!assumed || !(await params.isProgramMissing(machineName, program))) present.push(program);
  }
  return present;
}

/**
 * Vendors whose AI programs are installed and usable on any of the devices. Quota plays no part: a vendor that
 * merely ran out still counts, so it never lets a role fall back to the vendor it must differ from.
 */
export async function collectUsableVendors(params: UsableVendorsParams): Promise<UsableVendors> {
  // A program without a model list is judged by the models the role table gives it, fallbacks included.
  const roles = params.roles
    .filter((role) => !isSideTaskRole(role))
    .flatMap((role) => resolveRoleCandidates(role).map((candidate) => candidate.role));
  const vendorsOn = (machineName: string, aiPrograms: readonly AiProgramEntry[]) =>
    collectAvailableVendors({ herdrClient: params.deps.herdrClient, hcMachineName: machineName, aiPrograms, roles });
  const vendors = new Set<string>();

  for (const machineName of params.machineNames) {
    const found = await vendorsOn(machineName, await presentCliPrograms(params, machineName, roles));
    if (!found.ok) return found;
    for (const vendor of found.vendors) vendors.add(vendor);
  }

  const appPrograms = params.aiPrograms.filter((program) => program.mode === "gemini_app");
  for (const machineName of params.machineNames) {
    const found = await vendorsOn(machineName, appPrograms);
    if (!found.ok) return found;
    // Checking the app is slow, so only do it when it could add a vendor and the answer is still open.
    const added = found.vendors.filter((vendor) => !vendors.has(vendor));
    if (vendors.size > 1 || added.length === 0) continue;
    const preflight = await params.deps.geminiPreflight.check({ machine: machineName });
    if (preflight.ok) for (const vendor of added) vendors.add(vendor);
  }
  return { ok: true, vendors: [...vendors] };
}
