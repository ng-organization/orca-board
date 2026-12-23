import {
  resolveModelVendor,
  type AiProgramEntry,
  type RoleEntry,
} from "@orca-board/contract";

export interface VendorCheckPeer {
  readonly roleId: string;
  readonly aiProgram: string;
  readonly model: string;
}

interface EvaluateVendorDifferenceInput {
  readonly role: Pick<
    RoleEntry,
    "id" | "aiProgram" | "model" | "mustDifferVendorFrom"
  >;
  readonly peers: readonly VendorCheckPeer[];
  readonly programs: readonly AiProgramEntry[];
  readonly availableVendors: readonly string[];
}

type EvaluateVendorDifferenceResult =
  | {
      readonly ok: true;
      readonly degradedToSameVendor: boolean;
      readonly warning?: string;
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export function normalizeVendorName(raw: string): string {
  return raw.trim().toLowerCase();
}

function resolveRoleVendor(
  label: string,
  programId: string,
  model: string,
  programsById: ReadonlyMap<string, AiProgramEntry>,
):
  | { readonly ok: true; readonly vendor: string }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const program = programsById.get(programId);
  if (program === undefined) {
    return {
      ok: false,
      reason: "unknown_ai_program",
      message: `${label} references unknown AI program "${programId}"`,
    };
  }
  const vendor = resolveModelVendor(model, program);
  if (vendor === null || normalizeVendorName(vendor).length === 0) {
    return {
      ok: false,
      reason: "unknown_model_vendor",
      message: `Cannot resolve model vendor for ${label} (program "${programId}", model "${model}")`,
    };
  }
  return { ok: true, vendor: normalizeVendorName(vendor) };
}

function buildAvailableVendorSet(
  availableVendors: readonly string[],
): ReadonlySet<string> {
  const set = new Set<string>();
  for (const raw of availableVendors) {
    const normalized = normalizeVendorName(raw);
    if (normalized.length > 0) {
      set.add(normalized);
    }
  }
  return set;
}

function evaluateOnePeerVendor(params: {
  readonly role: EvaluateVendorDifferenceInput["role"];
  readonly roleVendor: string;
  readonly peer: VendorCheckPeer;
  readonly programsById: ReadonlyMap<string, AiProgramEntry>;
  readonly availableSet: ReadonlySet<string>;
}):
  | { readonly kind: "ok" }
  | { readonly kind: "degraded"; readonly detail: string }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const peerVendorRes = resolveRoleVendor(
    `peer role "${params.peer.roleId}"`,
    params.peer.aiProgram,
    params.peer.model,
    params.programsById,
  );
  if (!peerVendorRes.ok) return peerVendorRes;
  if (peerVendorRes.vendor !== params.roleVendor) return { kind: "ok" };

  if (
    normalizeVendorName(params.role.model) ===
    normalizeVendorName(params.peer.model)
  ) {
    return {
      ok: false,
      reason: "same_model_conflict",
      message: `Role "${params.role.id}" cannot use the exact same model "${params.role.model}" (vendor "${params.roleVendor}") as peer role "${params.peer.roleId}"`,
    };
  }
  if (params.availableSet.size === 1 && params.availableSet.has(params.roleVendor)) {
    return { kind: "degraded", detail: `${params.peer.roleId}:${params.peer.model}` };
  }
  return {
    ok: false,
    reason: "same_vendor_conflict",
    message: `Role "${params.role.id}" (model "${params.role.model}") shares vendor "${params.roleVendor}" with peer role "${params.peer.roleId}" (model "${params.peer.model}") while ${String(params.availableSet.size)} vendor(s) are available`,
  };
}

export function evaluateVendorDifference(
  input: EvaluateVendorDifferenceInput,
): EvaluateVendorDifferenceResult {
  if (input.role.mustDifferVendorFrom.length === 0) {
    return { ok: true, degradedToSameVendor: false };
  }
  const requiredRoles = new Set(input.role.mustDifferVendorFrom);
  const matchingPeers = input.peers.filter((peer) =>
    requiredRoles.has(peer.roleId),
  );
  if (matchingPeers.length === 0) {
    return { ok: true, degradedToSameVendor: false };
  }

  const programsById = new Map(
    input.programs.map((program) => [program.id, program]),
  );
  const roleVendorRes = resolveRoleVendor(
    `role "${input.role.id}"`,
    input.role.aiProgram,
    input.role.model,
    programsById,
  );
  if (!roleVendorRes.ok) return roleVendorRes;

  const availableSet = buildAvailableVendorSet(input.availableVendors);
  const degradedDetails: string[] = [];

  for (const peer of matchingPeers) {
    const outcome = evaluateOnePeerVendor({
      role: input.role,
      roleVendor: roleVendorRes.vendor,
      peer,
      programsById,
      availableSet,
    });
    if ("ok" in outcome) return outcome;
    if (outcome.kind === "degraded") degradedDetails.push(outcome.detail);
  }

  if (degradedDetails.length > 0) {
    return {
      ok: true,
      degradedToSameVendor: true,
      warning: `Degraded to same vendor "${roleVendorRes.vendor}" with a different model ("${input.role.model}" vs ${degradedDetails.join(", ")}) because only one model vendor is available`,
    };
  }
  return { ok: true, degradedToSameVendor: false };
}
