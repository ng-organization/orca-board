import { expect, it } from "vitest";
import {
  REMOVED_CONFIG_SECTION_SCHEMAS,
  SharedMergedConfigSchema,
  SharedOverrideConfigSchema,
} from "./shared-config-schema.ts";

const VALID_BASE = {
  server: {
    host: "127.0.0.1",
    port: 0,
    activity_throttle_ms: 400,
    sse_heartbeat_seconds: 20,
    sse_retention_max_events: 5000,
    sse_retention_max_hours: 24,
    crashed_agent_retention_hours: 24,
    shutdown_grace_ms: 5000,
  },
  herdr: {
    bin: "hc",
    reconnect_initial_ms: 500,
    reconnect_max_ms: 10000,
    heartbeat_timeout_ms: 45000,
    machine_poll_interval_ms: 5000,
    remote_exec_timeout_seconds: 5,
    project_cache_ttl_ms: 300000,
  },
  tailscale: {
    bin: "tailscale",
    refresh_seconds: 30,
  },
  logging: {
    max_diagnostic_file_bytes: 2097152,
    max_diagnostic_files: 5,
    max_operation_file_bytes: 5242880,
    max_operation_files: 10,
    max_usage_file_bytes: 5242880,
    max_usage_files: 10,
    ring_buffer_size: 200,
  },
  work_overview: {
    github_refresh_seconds: 60,
    merged_hours: 24,
  },
};

it("allows unknown backend-only top-level sections while rejecting removed config sections", () => {
  const withExtras = {
    ...VALID_BASE,
    providers: { agy: { enabled: true } },
    custom_backend: { extra: true },
  };
  expect(SharedMergedConfigSchema.safeParse(withExtras).success).toBe(true);
  expect(
    SharedOverrideConfigSchema.safeParse({
      providers: { agy: { enabled: false } },
      server: { port: 0 },
      tailscale: { refresh_seconds: 1 },
    }).success,
  ).toBe(true);

  for (const section of Object.keys(REMOVED_CONFIG_SECTION_SCHEMAS)) {
    const mergedRes = SharedMergedConfigSchema.safeParse({ ...VALID_BASE, [section]: {} });
    const mergedIssue = mergedRes.success ? undefined : mergedRes.error.issues[0];
    expect(mergedRes.success, section).toBe(false);
    expect(mergedIssue?.path).toEqual([section]);
    expect(mergedIssue?.message).toContain(`[${section}]`);
    expect(mergedIssue?.message).toMatch(/\bremove\b/iu);

    const overrideRes = SharedOverrideConfigSchema.safeParse({ [section]: { sample_key: 1 } });
    const overrideIssue = overrideRes.success ? undefined : overrideRes.error.issues[0];
    expect(overrideRes.success, section).toBe(false);
    expect(overrideIssue?.path).toEqual([section]);
    expect(overrideIssue?.message).toContain(`[${section}]`);
    expect(overrideIssue?.message).toMatch(/\bremove\b/iu);
  }
});

it("rejects invalid shared sections and reconnect_max_ms < reconnect_initial_ms", () => {
  expect(
    SharedMergedConfigSchema.safeParse({
      ...VALID_BASE,
      herdr: { ...VALID_BASE.herdr, reconnect_max_ms: 100 },
    }).success,
  ).toBe(false);

  expect(
    SharedOverrideConfigSchema.safeParse({
      server: { host: "0.0.0.0" },
    }).success,
  ).toBe(false);

  expect(
    SharedOverrideConfigSchema.safeParse({
      tailscale: { refresh_seconds: 0 },
    }).success,
  ).toBe(false);

  expect(
    SharedOverrideConfigSchema.safeParse({
      tailscale: { bin: "" },
    }).success,
  ).toBe(false);

  expect(
    SharedOverrideConfigSchema.safeParse({
      logging: { ring_buffer_size: 1 },
    }).success,
  ).toBe(false);

  // Contract layer validates RoleIdSchema syntax only (allows valid custom ids);
  // role existence against the effective role table is checked in host-runtime / CLI / Server.
  expect(
    SharedOverrideConfigSchema.safeParse({
      models: [{ role: "Invalid Role!", provider: "agy", model: "m" }],
    }).success,
  ).toBe(false);
  expect(
    SharedOverrideConfigSchema.safeParse({
      models: [{ role: "security_reviewer", provider: "agy", model: "m" }],
    }).success,
  ).toBe(true);

  expect(
    SharedMergedConfigSchema.safeParse({
      ...VALID_BASE,
      board: { default_locale: "zh-CN" },
    }).success,
  ).toBe(true);
  expect(
    SharedOverrideConfigSchema.safeParse({
      board: { default_locale: "en" },
    }).success,
  ).toBe(true);
  expect(
    SharedOverrideConfigSchema.safeParse({
      board: { default_locale: "fr" },
    }).success,
  ).toBe(false);
  expect(
    SharedOverrideConfigSchema.safeParse({
      board: { default_locale: "zh-CN", extra_key: true },
    }).success,
  ).toBe(false);
});

it.each([
  { key: "github_refresh_seconds", min: 60, max: 3600 },
  { key: "merged_hours", min: 1, max: 168 },
])("[work_overview] $key：只收 $min 到 $max 的整数，写错时指明是这一项", ({ key, min, max }) => {
  const problems = (value: unknown): unknown[] => [
    SharedMergedConfigSchema.safeParse({ ...VALID_BASE, work_overview: { ...VALID_BASE.work_overview, [key]: value } }),
    SharedOverrideConfigSchema.safeParse({ work_overview: { [key]: value } }),
  ].map(({ error }) => error?.issues.map((issue) => issue.path) ?? []);

  for (const value of [min, max]) expect(problems(value), String(value)).toEqual([[], []]);
  for (const value of [min - 1, max + 1, min + 0.5, String(min), null]) {
    expect(problems(value), String(value)).toEqual([[["work_overview", key]], [["work_overview", key]]]);
  }
});

it("[work_overview] 多余的键被拒，指明是这一节", () => {
  const extra = { ...VALID_BASE.work_overview, refresh: 5 };
  for (const result of [SharedMergedConfigSchema.safeParse({ ...VALID_BASE, work_overview: extra }), SharedOverrideConfigSchema.safeParse({ work_overview: extra })]) {
    expect(result.error?.issues).toMatchObject([{ code: "unrecognized_keys", path: ["work_overview"], keys: ["refresh"] }]);
  }
});
