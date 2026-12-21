import {
  resolveModelVendor,
  type AiProgramEntry,
  type Identity,
  type RoleEntry,
  type StartSideTaskInput,
} from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { forbiddenError, type WorkGroupServiceError } from "./work-group-access.ts";
import type { ResolvedSpawnTargetMachine } from "./work-group-spawn-checks.ts";
import { isSideTaskRole } from "./work-group-side-role.ts";
import { collectAvailableVendors } from "./work-group-spawn-vendor.ts";
import { evaluateVendorDifference, type VendorCheckPeer } from "./work-group-vendor-check.ts";

export interface SideVendorOutcome {
  readonly ok: true;
  readonly vendor: string;
  readonly degradedToSameVendor: boolean;
  readonly warning?: string;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function normalizeVendor(raw: string): string {
  return raw.trim().toLowerCase();
}

function combineWarnings(first: string | undefined, second: string | undefined): string | undefined {
  if (first !== undefined && second !== undefined) return `${first}; ${second}`;
  return first ?? second;
}

export function checkStartSideTaskAccess(
  identity: Identity,
  roles: readonly RoleEntry[],
): WorkGroupServiceError | null {
  if (identity.kind === "owner") return null;
  if (
    identity.kind === "role" &&
    roles.some((entry) => entry.id === identity.role && entry.layer === 1)
  ) {
    return null;
  }
  return forbiddenError(identity, "side.start");
}

export function validateSideRole(
  roleId: string,
  roles: readonly RoleEntry[],
  aiPrograms: readonly AiProgramEntry[],
): { readonly ok: true; readonly role: RoleEntry; readonly program: AiProgramEntry } | WorkGroupServiceError {
  const role = roles.find((entry) => entry.id === roleId);
  if (role === undefined) {
    return invalidInput("role", `Unknown role "${roleId}" in orchestration role table.`);
  }
  if (!isSideTaskRole(role)) {
    return invalidInput(
      "role",
      `Role "${role.id}" is not a layer-1 non-spawning read-only side task role (layer=${String(role.layer)}, canSpawnChildren=${String(role.canSpawnChildren)}, toolPolicy=${role.toolPolicy}; side roles require toolPolicy=read_only).`,
    );
  }
  const program = aiPrograms.find((entry) => entry.id === role.aiProgram);
  if (program === undefined) {
    return invalidInput("role", `Role "${role.id}" references unknown AI program "${role.aiProgram}".`);
  }
  if (role.invocation !== program.mode) {
    return invalidInput(
      "role",
      `Role "${role.id}" invocation "${role.invocation}" does not match AI program "${program.id}" mode "${program.mode}".`,
    );
  }
  return { ok: true, role, program };
}

function collectSideVendorPeers(
  role: RoleEntry,
  input: StartSideTaskInput,
  roles: readonly RoleEntry[],
):
  | { readonly ok: true; readonly mustDifferIds: readonly string[]; readonly peers: readonly VendorCheckPeer[] }
  | WorkGroupServiceError {
  if (input.authorRole !== undefined && !roles.some((entry) => entry.id === input.authorRole)) {
    return invalidInput("authorRole", `Unknown authorRole "${input.authorRole}" in orchestration role table.`);
  }
  const mustDifferSet = new Set(role.mustDifferVendorFrom);
  if (input.authorRole !== undefined) {
    mustDifferSet.add(input.authorRole);
  }
  const peers: VendorCheckPeer[] = [];
  for (const peerRoleId of mustDifferSet) {
    const peerRole = roles.find((entry) => entry.id === peerRoleId);
    if (peerRole !== undefined) {
      peers.push({ roleId: peerRole.id, aiProgram: peerRole.aiProgram, model: peerRole.model });
    }
  }
  return { ok: true, mustDifferIds: [...mustDifferSet], peers };
}

function checkExplicitAuthorVendor(params: {
  readonly role: RoleEntry;
  readonly roleVendor: string;
  readonly authorVendor: string;
  readonly availableVendors: readonly string[];
}): { readonly ok: true; readonly degraded: boolean; readonly warning?: string } | WorkGroupServiceError {
  const normalizedAuthor = normalizeVendor(params.authorVendor);
  if (normalizedAuthor !== params.roleVendor) {
    return { ok: true, degraded: false };
  }
  const availableSet = new Set(
    params.availableVendors.map(normalizeVendor).filter((v) => v.length > 0),
  );
  if (availableSet.size === 1 && availableSet.has(params.roleVendor)) {
    return {
      ok: true,
      degraded: true,
      warning: `Degraded to same vendor "${params.roleVendor}" for role "${params.role.id}" (authorVendor "${params.authorVendor}") because only one model vendor is available`,
    };
  }
  return invalidInput(
    "authorVendor",
    `Role "${params.role.id}" (model "${params.role.model}") shares vendor "${params.roleVendor}" with authorVendor "${params.authorVendor}" while ${String(availableSet.size)} vendor(s) are available`,
  );
}

export async function evaluateSideVendorPolicy(params: {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly roles: readonly RoleEntry[];
  readonly aiPrograms: readonly AiProgramEntry[];
  readonly input: StartSideTaskInput;
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly target: ResolvedSpawnTargetMachine;
}): Promise<SideVendorOutcome | WorkGroupServiceError> {
  const resolvedVendor = resolveModelVendor(params.role.model, params.program);
  if (resolvedVendor === null || normalizeVendor(resolvedVendor).length === 0) {
    return invalidInput(
      "role",
      `Cannot resolve model vendor for side role "${params.role.id}" (program "${params.program.id}", model "${params.role.model}").`,
    );
  }
  const vendor = normalizeVendor(resolvedVendor);
  const peerInfo = collectSideVendorPeers(params.role, params.input, params.roles);
  if (!peerInfo.ok) return peerInfo;
  const { mustDifferIds, peers } = peerInfo;
  if (mustDifferIds.length === 0 && params.input.authorVendor === undefined) {
    return { ok: true, vendor, degradedToSameVendor: false };
  }

  const availableRes = await collectAvailableVendors({
    herdrClient: params.herdrClient,
    hcMachineName: params.target.hcMachineName,
    aiPrograms: params.aiPrograms,
    roles: params.roles,
  });
  if (!availableRes.ok) return availableRes;

  const peerRes = evaluateVendorDifference({
    role: { ...params.role, mustDifferVendorFrom: [...mustDifferIds] },
    peers,
    programs: params.aiPrograms,
    availableVendors: availableRes.vendors,
  });
  if (!peerRes.ok) return invalidInput("role", peerRes.message);

  let degraded = peerRes.degradedToSameVendor;
  let warning = peerRes.warning;
  if (params.input.authorVendor !== undefined) {
    const authorRes = checkExplicitAuthorVendor({
      role: params.role,
      roleVendor: vendor,
      authorVendor: params.input.authorVendor,
      availableVendors: availableRes.vendors,
    });
    if (!authorRes.ok) return authorRes;
    degraded = degraded || authorRes.degraded;
    warning = combineWarnings(warning, authorRes.warning);
  }
  return {
    ok: true,
    vendor,
    degradedToSameVendor: degraded,
    ...(warning !== undefined ? { warning } : {}),
  };
}
