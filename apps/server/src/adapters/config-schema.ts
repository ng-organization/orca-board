import {
  AgentsSectionSchema,
  BoardSectionSchema,
  HerdrSectionSchema,
  LoggingSectionSchema,
  ModelAssignmentSchema,
  REMOVED_CONFIG_SECTION_SCHEMAS,
  ServerSectionSchema,
  TailscaleSectionSchema,
  refineSharedHerdrSection,
  type KnownCommandRule,
} from "@orca-board/contract";
import {
  findTomlPathLine,
  mergeConfigRecords as mergeRawConfigObjects,
} from "@orca-board/host-runtime";
import { z } from "zod";

export {
  findTomlPathLine,
  mergeRawConfigObjects,
  type KnownCommandRule,
};

const ProviderCommandConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  launch_command: z.array(z.string().min(1).max(200)).min(1).max(24).optional(),
  quota_command: z.array(z.string().min(1).max(200)).min(1).max(24).optional(),
});

const ProvidersSectionSchema = z.strictObject({
  claude_code: ProviderCommandConfigSchema.optional(),
  agy: ProviderCommandConfigSchema.optional(),
  codex: ProviderCommandConfigSchema.optional(),
});

const ServerAgentsSectionSchema = AgentsSectionSchema.required({
  slash_commands_probe_timeout_seconds: true,
});

export const RawConfigSchema = z
  .strictObject({
    server: ServerSectionSchema,
    herdr: HerdrSectionSchema,
    tailscale: TailscaleSectionSchema,
    logging: LoggingSectionSchema,
    board: BoardSectionSchema.optional(),
    models: z.array(ModelAssignmentSchema).optional(),
    providers: ProvidersSectionSchema.optional(),
    agents: ServerAgentsSectionSchema,
    ...REMOVED_CONFIG_SECTION_SCHEMAS,
  })
  .superRefine(refineSharedHerdrSection);

export type RawConfig = z.infer<typeof RawConfigSchema>;

export const PartialOverrideConfigSchema = z.strictObject({
  server: ServerSectionSchema.partial().optional(),
  herdr: HerdrSectionSchema.partial().optional(),
  tailscale: TailscaleSectionSchema.partial().optional(),
  logging: LoggingSectionSchema.partial().optional(),
  board: BoardSectionSchema.optional(),
  models: z.array(ModelAssignmentSchema).optional(),
  providers: ProvidersSectionSchema.partial().optional(),
  agents: AgentsSectionSchema.partial().optional(),
  ...REMOVED_CONFIG_SECTION_SCHEMAS,
});
