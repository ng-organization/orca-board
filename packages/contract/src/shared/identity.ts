import { z } from "zod";
import {
  AgentIdSchema,
  MachineCodeSchema,
  ProjectIdSchema,
  RoleInstanceIdSchema,
  WorkGroupIdSchema,
  extractLocalProjectMachineCode,
  isProjectCompatibleWithMachine,
  isScopedToMachine,
} from "./identifiers.ts";
import { LIAISON_ROLE_ID, WorkGroupRoleIdSchema } from "./vocabulary.ts";

export const OwnerIdentitySchema = z.strictObject({
  kind: z.literal("owner"),
});
export type OwnerIdentity = z.infer<typeof OwnerIdentitySchema>;

function checkRoleProjectMachine(
  identity: { readonly projectId: string; readonly machineCode: string },
  ctx: z.RefinementCtx,
): void {
  if (
    !isProjectCompatibleWithMachine(identity.projectId, identity.machineCode)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "local projectId must match role machineCode",
    });
  }
}

export const LiaisonRoleIdentitySchema = z
  .strictObject({
    kind: z.literal("role"),
    role: z.literal(LIAISON_ROLE_ID),
    machineCode: MachineCodeSchema,
    projectId: ProjectIdSchema,
    workGroupId: z.null(),
    issueNumber: z.null(),
    roleInstanceId: RoleInstanceIdSchema.optional(),
  })
  .superRefine(checkRoleProjectMachine);
export type LiaisonRoleIdentity = z.infer<typeof LiaisonRoleIdentitySchema>;

export const WorkGroupRoleIdentitySchema = z
  .strictObject({
    kind: z.literal("role"),
    role: WorkGroupRoleIdSchema,
    machineCode: MachineCodeSchema,
    projectId: ProjectIdSchema,
    workGroupId: WorkGroupIdSchema,
    issueNumber: z.number().int().min(1),
    roleInstanceId: RoleInstanceIdSchema.optional(),
  })
  .superRefine((identity, ctx) => {
    checkRoleProjectMachine(identity, ctx);
    const localMachine = extractLocalProjectMachineCode(identity.projectId);
    if (
      localMachine !== null &&
      !isScopedToMachine(identity.workGroupId, localMachine)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["workGroupId"],
        message: "workGroupId for a local project must match project machineCode",
      });
    }
  });
export type WorkGroupRoleIdentity = z.infer<typeof WorkGroupRoleIdentitySchema>;

export const RoleIdentitySchema = z.union([
  LiaisonRoleIdentitySchema,
  WorkGroupRoleIdentitySchema,
]);
export type RoleIdentity = z.infer<typeof RoleIdentitySchema>;

export const StandaloneAgentIdentitySchema = z
  .strictObject({
    kind: z.literal("standalone_agent"),
    machineCode: MachineCodeSchema,
    agentId: AgentIdSchema,
  })
  .superRefine((identity, ctx) => {
    if (!isScopedToMachine(identity.agentId, identity.machineCode)) {
      ctx.addIssue({
        code: "custom",
        path: ["agentId"],
        message: "agentId must match machineCode prefix",
      });
    }
  });
export type StandaloneAgentIdentity = z.infer<
  typeof StandaloneAgentIdentitySchema
>;

export const IdentitySchema = z.union([
  OwnerIdentitySchema,
  RoleIdentitySchema,
  StandaloneAgentIdentitySchema,
]);
export type Identity = z.infer<typeof IdentitySchema>;
