import { z } from "zod";
import { AgentProviderSchema, RoleIdSchema } from "../shared/vocabulary.ts";
import { QuotaToolsSectionSchema } from "../quota/quota-tool-schemas.ts";
import {
  mergeAndResolveRemoteAliases,
  resolveRemoteAliases,
  type RemoteAliasLayer,
  type ResolveRemoteAliasesResult,
} from "../config/remote-aliases.ts";

export const RoleEffortSchema = z.enum(["low", "medium", "high", "max"]);

export const ModelAssignmentSchema = z.strictObject({
  role: RoleIdSchema,
  provider: z.string().min(1).max(80),
  model: z.string().min(1).max(160),
  effort: RoleEffortSchema.optional(),
  command: z.array(z.string().min(1).max(200)).min(1).max(24).optional(),
  max_concurrent: z.number().int().min(1).max(20).optional(),
});
export type ModelAssignmentConfig = z.infer<typeof ModelAssignmentSchema>;

export const KnownCommandRuleSchema = z.strictObject({
  provider: AgentProviderSchema,
  names: z.array(z.string().min(1).max(120)).min(1),
  argv_patterns: z.array(z.string().min(1).max(200)).optional(),
});
export type KnownCommandRule = z.infer<typeof KnownCommandRuleSchema>;

export const ServerSectionSchema = z.strictObject({
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(0).max(65535),
  activity_throttle_ms: z.number().int().min(0).max(10000),
  sse_heartbeat_seconds: z.number().int().min(1).max(120),
  sse_retention_max_events: z.number().int().min(10).max(100000),
  sse_retention_max_hours: z.number().int().min(1).max(168),
  crashed_agent_retention_hours: z.number().int().min(1).max(168),
  shutdown_grace_ms: z.number().int().min(100).max(30000),
});

export const HerdrSectionSchema = z.strictObject({
  bin: z.string().min(1).max(512),
  reconnect_initial_ms: z.number().int().min(50).max(60000),
  reconnect_max_ms: z.number().int().min(100).max(300000),
  heartbeat_timeout_ms: z.number().int().min(1000).max(300000),
  machine_poll_interval_ms: z.number().int().min(200).max(300000),
  remote_exec_timeout_seconds: z.number().int().min(1).max(60),
  project_cache_ttl_ms: z.number().int().min(1000).max(3600000),
});

export const TailscaleSectionSchema = z.strictObject({
  bin: z.string().min(1).max(512),
  refresh_seconds: z.number().int().min(1).max(3600),
});

export const WorkOverviewSectionSchema = z.strictObject({
  // Answers from GitHub are cached for 30 seconds; asking sooner would pair new issues with old label times.
  github_refresh_seconds: z.number().int().min(60).max(3600),
  merged_hours: z.number().int().min(1).max(168),
});

export const LoggingSectionSchema = z.strictObject({
  max_diagnostic_file_bytes: z.number().int().min(4096).max(104857600),
  max_diagnostic_files: z.number().int().min(1).max(50),
  max_operation_file_bytes: z.number().int().min(4096).max(104857600),
  max_operation_files: z.number().int().min(1).max(50),
  max_usage_file_bytes: z.number().int().min(4096).max(104857600),
  max_usage_files: z.number().int().min(1).max(50),
  ring_buffer_size: z.number().int().min(10).max(5000),
});

export const SLASH_COMMANDS_PROBE_TIMEOUT_MAX_SECONDS = 20;

export const AgentsSectionSchema = z.strictObject({
  known_commands: z.array(KnownCommandRuleSchema).optional(),
  slash_commands_probe_timeout_seconds: z
    .number()
    .int()
    .min(1)
    .max(SLASH_COMMANDS_PROBE_TIMEOUT_MAX_SECONDS)
    .optional(),
});

const PositiveIntegerSchema = z.number().int().positive();

/** `[artifacts]`: every key is required, and there are no defaults outside defaults.toml. */
const ArtifactsFieldsSchema = z.strictObject({
  max_image_bytes: PositiveIntegerSchema,
  max_html_bytes: PositiveIntegerSchema,
  max_image_pixels: PositiveIntegerSchema,
  max_images: PositiveIntegerSchema,
  max_request_bytes: PositiveIntegerSchema,
  max_total_bytes: PositiveIntegerSchema,
  // A hundred years: far past it, "now minus retention" is no longer a date.
  retention_days: PositiveIntegerSchema.max(36_500),
});

export const PartialArtifactsSectionSchema = ArtifactsFieldsSchema.partial();

/** The whole section, with the limits checked against each other. */
export const ArtifactsSectionSchema = ArtifactsFieldsSchema.superRefine((section, ctx) => {
  for (const single of ["max_image_bytes", "max_html_bytes"] as const) {
    if (section.max_request_bytes <= section[single]) {
      ctx.addIssue({ code: "custom", path: ["max_request_bytes"], message: `max_request_bytes must be > ${single}` });
    }
  }
  if (section.max_total_bytes < section.max_request_bytes) {
    ctx.addIssue({ code: "custom", path: ["max_total_bytes"], message: "max_total_bytes must be >= max_request_bytes" });
  }
});

export function refineSharedHerdrSection(
  cfg: { readonly herdr: { readonly reconnect_initial_ms: number; readonly reconnect_max_ms: number } },
  ctx: z.RefinementCtx,
): void {
  if (cfg.herdr.reconnect_max_ms < cfg.herdr.reconnect_initial_ms) {
    ctx.addIssue({
      code: "custom",
      path: ["herdr", "reconnect_max_ms"],
      message: "reconnect_max_ms must be >= reconnect_initial_ms",
    });
  }
}

function removedSectionSchema(sectionName: string) {
  return z
    .undefined({
      error: `The [${sectionName}] section has been removed; remove the [${sectionName}] section from your configuration file.`,
    })
    .optional();
}

export const REMOVED_CONFIG_SECTION_SCHEMAS = {
  hub: removedSectionSchema("hub"),
  isolation: removedSectionSchema("isolation"),
  front_gate: removedSectionSchema("front_gate"),
} as const;

export const BoardLocaleSchema = z.enum(["zh-CN", "en"]);
export type BoardLocale = z.infer<typeof BoardLocaleSchema>;

export const MAX_MACHINE_NAME_LENGTH = 120;
export const DEFAULT_LOCAL_MACHINE_FALLBACK_NAME = "board-host";
export const INTERNAL_MACHINE_CODE_NAME_PATTERN = /^m[1-9]\d*$/iu;

export function isInternalMachineCodeLabel(value: string): boolean {
  return INTERNAL_MACHINE_CODE_NAME_PATTERN.test(value.trim());
}

export const BoardMachineNameSchema = z
  .string()
  .trim()
  .min(1, "machine_name must be non-empty after trimming")
  .max(
    MAX_MACHINE_NAME_LENGTH,
    `machine_name must be at most ${String(MAX_MACHINE_NAME_LENGTH)} characters`,
  )
  .refine(
    (value) => !INTERNAL_MACHINE_CODE_NAME_PATTERN.test(value),
    "machine_name must not use an internal machine code format like m1 or m2",
  );

export const BoardSectionSchema = z.strictObject({
  default_locale: BoardLocaleSchema.optional(),
  machine_name: BoardMachineNameSchema.optional(),
});
export type BoardSectionConfig = z.infer<typeof BoardSectionSchema>;

const RawProjectsSectionSchema = z.strictObject({
  remote_aliases: z.record(z.string(), z.string()).optional(),
});

export const ProjectsSectionSchema = RawProjectsSectionSchema.superRefine(
  (section, ctx) => {
    if (section.remote_aliases === undefined) return;
    const result = resolveRemoteAliases(section.remote_aliases);
    if (!result.ok) {
      for (const issue of result.issues) {
        ctx.addIssue({
          code: "custom",
          path: ["remote_aliases", issue.key],
          message: issue.message,
        });
      }
    }
  },
);
export type ProjectsSectionConfig = z.infer<typeof ProjectsSectionSchema>;

/**
 * Extracts `[projects.remote_aliases]` string maps from ordered config layers
 * (later layers override earlier entries by normalized source URL) and
 * validates/resolves them through `mergeAndResolveRemoteAliases`.
 */
export function resolveLayeredProjectsAliases(
  layers: readonly {
    readonly source: string;
    readonly config: Readonly<Record<string, unknown>>;
  }[],
): ResolveRemoteAliasesResult {
  const aliasLayers: RemoteAliasLayer[] = [];
  for (const layer of layers) {
    const parsed = RawProjectsSectionSchema.safeParse(layer.config["projects"]);
    if (parsed.success && parsed.data.remote_aliases !== undefined) {
      aliasLayers.push({
        source: layer.source,
        entries: parsed.data.remote_aliases,
      });
    }
  }
  if (aliasLayers.length === 0) {
    return { ok: true, aliases: {}, mergedRaw: {} };
  }
  return mergeAndResolveRemoteAliases(aliasLayers);
}

export const AI_PROGRAM_BIN_KEYS = ["claude", "agy", "codex"] as const;
export type AiProgramBinKey = (typeof AI_PROGRAM_BIN_KEYS)[number];

export const AiProgramBinPathSchema = z
  .string()
  .trim()
  .min(1, "ai_programs path must be a non-empty absolute path")
  .max(512)
  .refine(
    (value) => !/[\r\n\0]/u.test(value),
    "ai_programs path must not contain control characters or newlines",
  )
  .refine(
    (value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value),
    "ai_programs path must be an absolute path",
  );

export const AiProgramsSectionSchema = z.strictObject({
  claude: AiProgramBinPathSchema.optional(),
  agy: AiProgramBinPathSchema.optional(),
  codex: AiProgramBinPathSchema.optional(),
});
export type AiProgramsSectionConfig = z.infer<typeof AiProgramsSectionSchema>;

export const SharedMergedConfigSchema = z
  .looseObject({
    server: ServerSectionSchema,
    herdr: HerdrSectionSchema,
    tailscale: TailscaleSectionSchema,
    logging: LoggingSectionSchema,
    work_overview: WorkOverviewSectionSchema,
    board: BoardSectionSchema.optional(),
    projects: ProjectsSectionSchema.optional(),
    models: z.array(ModelAssignmentSchema).optional(),
    quota_tools: QuotaToolsSectionSchema.optional(),
    ai_programs: AiProgramsSectionSchema.optional(),
    agents: AgentsSectionSchema.optional(),
    artifacts: ArtifactsSectionSchema.optional(),
    ...REMOVED_CONFIG_SECTION_SCHEMAS,
  })
  .superRefine(refineSharedHerdrSection);

export type SharedMergedConfig = z.infer<typeof SharedMergedConfigSchema>;

export const SharedOverrideConfigSchema = z.looseObject({
  server: ServerSectionSchema.partial().optional(),
  herdr: HerdrSectionSchema.partial().optional(),
  tailscale: TailscaleSectionSchema.partial().optional(),
  logging: LoggingSectionSchema.partial().optional(),
  work_overview: WorkOverviewSectionSchema.partial().optional(),
  board: BoardSectionSchema.optional(),
  projects: ProjectsSectionSchema.optional(),
  models: z.array(ModelAssignmentSchema).optional(),
  quota_tools: QuotaToolsSectionSchema.optional(),
  ai_programs: AiProgramsSectionSchema.optional(),
  agents: AgentsSectionSchema.partial().optional(),
  artifacts: PartialArtifactsSectionSchema.optional(),
  ...REMOVED_CONFIG_SECTION_SCHEMAS,
});
