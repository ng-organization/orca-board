import type { z } from "zod";
import type { RoleKind } from "./roles.ts";

interface CheckedRole {
  readonly id: string;
  readonly layer: number;
  readonly canSpawnChildren: boolean;
  readonly rootRoleId?: string | undefined;
  readonly kind?: RoleKind | undefined;
  readonly commandSandbox?: boolean | undefined;
}

export function checkSideRole(role: CheckedRole, ctx: z.RefinementCtx): void {
  if (role.kind !== "side") return;
  const hint = 'Roles with kind = "side" need layer = 1 and can_spawn_children = false.';
  if (role.layer !== 1) {
    ctx.addIssue({ code: "custom", path: ["layer"], message: `side role "${role.id}" must be on layer 1`, params: { hint } });
  }
  if (role.canSpawnChildren) {
    ctx.addIssue({ code: "custom", path: ["canSpawnChildren"], message: `side role "${role.id}" cannot spawn children`, params: { hint } });
  }
}

/** The only role allowed to turn on `command_sandbox`, together with the roles derived from it. */
const COMMAND_SANDBOX_ROOT_ROLE_ID = "reviewer";

export function checkCommandSandboxRole(role: CheckedRole, ctx: z.RefinementCtx): void {
  if (role.commandSandbox !== true) return;
  if (role.kind !== "side" && (role.rootRoleId ?? role.id) === COMMAND_SANDBOX_ROOT_ROLE_ID) return;
  ctx.addIssue({
    code: "custom",
    path: ["commandSandbox"],
    message: `role "${role.id}" cannot set command_sandbox`,
    params: { hint: `Only the "${COMMAND_SANDBOX_ROOT_ROLE_ID}" role and roles that extend it can set command_sandbox.` },
  });
}
