import { z } from "zod";
import { BearerTokenSchema } from "../shared/identifiers.ts";
import {
  RoleIdentitySchema,
  StandaloneAgentIdentitySchema,
} from "../shared/identity.ts";

const HttpBackendUrlSchema = z
  .url()
  .refine(
    (raw) => raw.startsWith("http://") || raw.startsWith("https://"),
    "backendUrl must use http:// or https://",
  );

export const StagedCredentialFileSchema = z.strictObject({
  token: BearerTokenSchema,
  backendUrl: HttpBackendUrlSchema,
  contractVersion: z.string().min(1).max(64),
  isWorkerRole: z.boolean(),
});
export type StagedCredentialFile = z.infer<typeof StagedCredentialFileSchema>;

const IdentityRestrictedCredentialFileSchema = z.strictObject({
  token: BearerTokenSchema,
  identity: z.union([RoleIdentitySchema, StandaloneAgentIdentitySchema]),
  backendUrl: HttpBackendUrlSchema.optional(),
});

export const RestrictedCredentialFileSchema = z.union([
  StagedCredentialFileSchema,
  IdentityRestrictedCredentialFileSchema,
]);
export type RestrictedCredentialFile = z.infer<
  typeof RestrictedCredentialFileSchema
>;
