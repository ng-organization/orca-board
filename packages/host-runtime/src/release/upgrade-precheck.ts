import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  loadOrchestrationConfig,
} from "../config/orchestration-config.ts";

export interface PrecheckExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode: string | null;
}

export type PrecheckCommandRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { readonly env?: Readonly<Record<string, string | undefined>> },
) => Promise<PrecheckExecResult>;

export type NodeSmokePrecheckResult =
  | { readonly ok: true; readonly nodeVersionOutput: string }
  | { readonly ok: false; readonly detail: string };

export type MigrationPrecheckResult =
  | { readonly ok: true; readonly usedBundledMigrations: boolean }
  | { readonly ok: false; readonly detail: string };

export type ConfigPrecheckDelegationResult =
  | { readonly delegated: false }
  | { readonly delegated: true; readonly ok: true; readonly port: number }
  | {
      readonly delegated: true;
      readonly ok: false;
      readonly kind: "config" | "orch";
      readonly detail: string;
      readonly failureEnvelope?: unknown;
    };

function summarizeExecFailure(res: PrecheckExecResult): string {
  const stderr = res.stderr.trim();
  if (stderr.length > 0) return stderr;
  const stdout = res.stdout.trim();
  if (stdout.length > 0) return stdout;
  if (res.spawnErrorCode !== null) return res.spawnErrorCode;
  return res.timedOut ? "timed_out" : `exit=${String(res.exitCode)}`;
}

export async function runBundledNodeSmokePrecheck(
  stagingDir: string,
  runCommand: PrecheckCommandRunner,
): Promise<NodeSmokePrecheckResult> {
  const nodeBin = join(stagingDir, "bin", "node");
  const nodeRes = await runCommand(nodeBin, ["--version"], 5_000);
  if (
    nodeRes.spawnErrorCode !== null ||
    nodeRes.timedOut ||
    nodeRes.exitCode !== 0 ||
    nodeRes.stdout.trim().length === 0
  ) {
    return { ok: false, detail: summarizeExecFailure(nodeRes) };
  }
  const orcaBin = join(stagingDir, "bin", "orca");
  if (existsSync(orcaBin)) {
    const orcaRes = await runCommand(orcaBin, ["--version"], 8_000);
    if (orcaRes.spawnErrorCode !== null || orcaRes.timedOut || orcaRes.exitCode !== 0) {
      return { ok: false, detail: summarizeExecFailure(orcaRes) };
    }
  }
  return { ok: true, nodeVersionOutput: nodeRes.stdout.trim() };
}

const MIGRATION_RUNNER_SOURCE = [
  'import { DatabaseSync } from "node:sqlite";',
  'import { pathToFileURL } from "node:url";',
  "const [migrationsPath, copyDbPath, backupsDir] = process.argv.slice(2);",
  "const mod = await import(pathToFileURL(migrationsPath).href);",
  "const db = new DatabaseSync(copyDbPath);",
  "try {",
  '  const pre = db.prepare("PRAGMA quick_check").get();',
  '  if (!pre || pre.quick_check !== "ok") {',
  '    throw new Error(`quick_check=${String(pre?.quick_check ?? "unknown")}`);',
  "  }",
  "  mod.runSqliteMigrations({ db, dbFile: copyDbPath, backupsDir });",
  '  const post = db.prepare("PRAGMA quick_check").get();',
  '  if (!post || post.quick_check !== "ok") {',
  '    throw new Error(`post_quick_check=${String(post?.quick_check ?? "unknown")}`);',
  "  }",
  '  process.stdout.write(JSON.stringify({ orcaMigrationPreflightOk: true }) + "\\n");',
  "} finally {",
  "  db.close();",
  "}",
  "",
].join("\n");

export async function runBundledSqliteMigrationPrecheck(params: {
  readonly dbFile: string;
  readonly stagingDir: string;
  readonly runCommand: PrecheckCommandRunner;
  readonly exportVacuumCopy: (srcDbFile: string, destFile: string) => void;
  readonly fallbackCheckCopy: (
    copyPath: string,
  ) => { readonly ok: true } | { readonly ok: false; readonly detail: string };
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<MigrationPrecheckResult> {
  if (!existsSync(params.dbFile)) {
    return { ok: true, usedBundledMigrations: false };
  }
  const rand = randomBytes(4).toString("hex");
  const copyPath = join(params.stagingDir, `.preflight-db-${rand}.sqlite`);
  const runnerPath = join(params.stagingDir, `.preflight-mig-${rand}.mjs`);
  const tempBackupsDir = join(params.stagingDir, `.preflight-mig-backups-${rand}`);
  try {
    mkdirSync(dirname(copyPath), { recursive: true });
    params.exportVacuumCopy(params.dbFile, copyPath);
    const migrationsPath = join(
      params.stagingDir,
      "app",
      "apps",
      "server",
      "src",
      "adapters",
      "sqlite-migrations.ts",
    );
    if (!existsSync(migrationsPath)) {
      const fb = params.fallbackCheckCopy(copyPath);
      return fb.ok ? { ok: true, usedBundledMigrations: false } : fb;
    }
    mkdirSync(tempBackupsDir, { recursive: true, mode: 0o700 });
    writeFileSync(runnerPath, MIGRATION_RUNNER_SOURCE, "utf8");
    const res = await params.runCommand(
      join(params.stagingDir, "bin", "node"),
      [runnerPath, migrationsPath, copyPath, tempBackupsDir],
      15_000,
      params.env !== undefined ? { env: params.env } : undefined,
    );
    if (
      res.spawnErrorCode !== null ||
      res.timedOut ||
      res.exitCode !== 0 ||
      !res.stdout.includes('"orcaMigrationPreflightOk":true')
    ) {
      return { ok: false, detail: summarizeExecFailure(res) };
    }
    return { ok: true, usedBundledMigrations: true };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(copyPath, { force: true });
    rmSync(`${copyPath}-wal`, { force: true });
    rmSync(`${copyPath}-shm`, { force: true });
    rmSync(runnerPath, { force: true });
    rmSync(tempBackupsDir, { recursive: true, force: true });
  }
}

const CONFIG_RUNNER_SOURCE = [
  'import { pathToFileURL } from "node:url";',
  "const [cliCfgPath, orchModPath, payloadJson] = process.argv.slice(2);",
  "const input = JSON.parse(payloadJson);",
  "const cliMod = await import(pathToFileURL(cliCfgPath).href);",
  "const orchMod = await import(pathToFileURL(orchModPath).href);",
  "const cfgRes = await cliMod.resolveCliConfig({",
  "  env: input.env,",
  "  homeDir: input.homeDir,",
  "  ...(input.orcaHomeOverride !== undefined",
  "    ? { orcaHomeOverride: input.orcaHomeOverride }",
  "    : {}),",
  "  ...(input.portOverride !== undefined",
  "    ? { portOverride: input.portOverride }",
  "    : {}),",
  "});",
  "if (!cfgRes.ok) {",
  "  const errObj = cfgRes.failure.envelope?.error;",
  '  const detail = errObj?.detail ?? errObj?.message ?? "invalid config";',
  "  const out = {",
  "    orcaConfigPrecheck: true,",
  "    ok: false,",
  '    kind: "config",',
  "    envelope: cfgRes.failure.envelope,",
  "    detail,",
  "  };",
  '  process.stdout.write(JSON.stringify(out) + "\\n");',
  "  process.exit(2);",
  "}",
  "try {",
  "  await orchMod.loadOrchestrationConfig({",
  "    localOverridePath: input.localOverridePath,",
  "    env: input.env,",
  "  });",
  "} catch (err) {",
  "  const detail = err instanceof Error ? err.message : String(err);",
  '  const out = { orcaConfigPrecheck: true, ok: false, kind: "orch", detail };',
  '  process.stdout.write(JSON.stringify(out) + "\\n");',
  "  process.exit(2);",
  "}",
  "const okOut = { orcaConfigPrecheck: true, ok: true, port: cfgRes.config.port };",
  'process.stdout.write(JSON.stringify(okOut) + "\\n");',
  "",
].join("\n");

async function parseConfigPrecheckMarker(
  markerLine: string,
  res: PrecheckExecResult,
): Promise<ConfigPrecheckDelegationResult> {
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const OutSchema = z.looseObject({
    ok: z.boolean(),
    port: z.number().int().positive().optional(),
    kind: z.enum(["config", "orch"]).optional(),
    detail: z.string().optional(),
    envelope: z.unknown().optional(),
  });
  const parsed = parseJson(markerLine, OutSchema);
  if (parsed.ok && parsed.port !== undefined) {
    return { delegated: true, ok: true, port: parsed.port };
  }
  return {
    delegated: true,
    ok: false,
    kind: parsed.kind ?? "config",
    detail: parsed.detail ?? summarizeExecFailure(res),
    ...(parsed.envelope !== undefined ? { failureEnvelope: parsed.envelope } : {}),
  };
}

export async function runBundledConfigAndOrchPrecheck(params: {
  readonly stagingDir: string;
  readonly configDir: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly runCommand: PrecheckCommandRunner;
}): Promise<ConfigPrecheckDelegationResult> {
  const cliCfgPath = join(params.stagingDir, "app", "apps", "cli", "src", "config", "config.ts");
  const orchModPath = join(
    params.stagingDir,
    "app",
    "packages",
    "host-runtime",
    "src",
    "config",
    "orchestration-config.ts",
  );
  if (!existsSync(cliCfgPath) || !existsSync(orchModPath)) return { delegated: false };
  const runnerPath = join(params.stagingDir, `.preflight-cfg-${randomBytes(4).toString("hex")}.mjs`);
  const localOverridePath = join(params.configDir, ORCHESTRATION_OVERRIDE_FILE_NAME);
  try {
    writeFileSync(runnerPath, CONFIG_RUNNER_SOURCE, "utf8");
    const payloadJson = JSON.stringify({
      env: params.env,
      homeDir: params.homeDir,
      localOverridePath,
      ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
      ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    });
    const res = await params.runCommand(
      join(params.stagingDir, "bin", "node"),
      [runnerPath, cliCfgPath, orchModPath, payloadJson],
      15_000,
      { env: params.env },
    );
    const markerLine = res.stdout
      .split(/\r?\n/u)
      .find((line) => line.includes('"orcaConfigPrecheck":true'));
    if (markerLine !== undefined) return await parseConfigPrecheckMarker(markerLine, res);
    if (res.spawnErrorCode !== null || res.timedOut || res.exitCode !== 0) {
      return { delegated: true, ok: false, kind: "config", detail: summarizeExecFailure(res) };
    }
    return { delegated: false };
  } finally {
    rmSync(runnerPath, { force: true });
  }
}

export async function validateLocalOrchestrationOverrideInProcess(
  configDir: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  try {
    await loadOrchestrationConfig({
      localOverridePath: join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME),
      env,
    });
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
