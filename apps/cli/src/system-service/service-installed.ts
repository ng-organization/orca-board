import { SharedOverrideConfigSchema } from "@orca-board/contract";
import {
  LOOPBACK_HOST,
  parseLaunchdPlistEnvironment,
  resolveRuntimePaths,
  resolveRuntimePort,
} from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import {
  waitForServiceReady,
  type HealthTailscaleHostSnapshot,
  type ManagerRuntimeSnapshot,
} from "./service-platform.ts";
import {
  buildMutationOutput,
  buildNotReadyError,
  settleInstalledTailscaleHost,
  type ServiceManagerKind,
  type ServiceMutationOutput,
  type ServiceOpContext,
  type ServiceOpResult,
} from "./service-types.ts";

export { parseLaunchdPlistEnvironment };

export interface InstalledServiceRuntime {
  readonly installed: boolean;
  readonly recordedEnvFile: string | null;
  readonly port: number;
  readonly baseUrl: string;
  readonly logDir: string;
  readonly stateDir: string | null;
}

type SystemdServiceDirective =
  | { readonly kind: "env_file"; readonly path: string }
  | { readonly kind: "env_inline"; readonly raw: string };

function parseSingleServiceDirective(trimmed: string): SystemdServiceDirective | null {
  if (trimmed.startsWith("EnvironmentFile=")) {
    let rawPath = trimmed.slice("EnvironmentFile=".length).trim();
    if (rawPath.startsWith("-")) rawPath = rawPath.slice(1).trim();
    return { kind: "env_file", path: rawPath.replaceAll("%%", "%") };
  }
  if (trimmed.startsWith("Environment=")) {
    return { kind: "env_inline", raw: trimmed.slice("Environment=".length).trim() };
  }
  return null;
}

function parseSystemdServiceDirectives(unitText: string): readonly SystemdServiceDirective[] {
  const directives: SystemdServiceDirective[] = [];
  let inServiceSection = false;
  for (const rawLine of unitText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inServiceSection = trimmed === "[Service]";
      continue;
    }
    if (!inServiceSection) continue;
    const directive = parseSingleServiceDirective(trimmed);
    if (directive !== null) directives.push(directive);
  }
  return directives;
}

export function parseSystemdUnitEnvironmentFile(unitText: string): string | null {
  const directives = parseSystemdServiceDirectives(unitText);
  let lastPath: string | null = null;
  for (const item of directives) {
    if (item.kind === "env_file") {
      lastPath = item.path.length > 0 ? item.path : null;
    }
  }
  return lastPath;
}

function unescapeSystemdEnvValue(raw: string): string {
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return unquoted
    .replaceAll("\\n", "\n")
    .replaceAll("\\r", "\r")
    .replaceAll('\\"', '"')
    .replaceAll("\\\\", "\\");
}

export function parseSystemdEnvFile(envText: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rawLine of envText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key.length > 0) out[key] = unescapeSystemdEnvValue(trimmed.slice(eqIdx + 1).trim());
  }
  return out;
}

function consumeQuotedToken(raw: string, start: number): { readonly token: string; readonly nextIdx: number } {
  const quote = raw[start];
  let out = "";
  let idx = start + 1;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === "\\" && quote === '"' && idx + 1 < raw.length) {
      const next = raw[idx + 1];
      out += next === "n" ? "\n" : next === "r" ? "\r" : (next ?? "");
      idx += 2;
      continue;
    }
    if (ch === quote) return { token: out, nextIdx: idx + 1 };
    out += ch ?? "";
    idx += 1;
  }
  return { token: out, nextIdx: idx };
}

function consumeUnquotedToken(raw: string, start: number): { readonly token: string; readonly nextIdx: number } {
  let out = "";
  let idx = start;
  while (idx < raw.length && !/\s/u.test(raw[idx] ?? "")) {
    const ch = raw[idx];
    if (ch === "\\" && idx + 1 < raw.length) {
      out += raw[idx + 1] ?? "";
      idx += 2;
      continue;
    }
    out += ch ?? "";
    idx += 1;
  }
  return { token: out, nextIdx: idx };
}

export function parseSystemdInlineEnvironment(raw: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  let idx = 0;
  while (idx < raw.length) {
    while (idx < raw.length && /\s/u.test(raw[idx] ?? "")) idx += 1;
    if (idx >= raw.length) break;
    const ch = raw[idx];
    const consumed = ch === '"' || ch === "'" ? consumeQuotedToken(raw, idx) : consumeUnquotedToken(raw, idx);
    idx = consumed.nextIdx;
    const eqIdx = consumed.token.indexOf("=");
    if (eqIdx > 0) {
      const key = consumed.token.slice(0, eqIdx).trim();
      const val = consumed.token.slice(eqIdx + 1).replaceAll("%%", "%");
      if (key.length > 0) out[key] = val;
    }
  }
  return out;
}

async function readTomlServerPort(
  configFilePath: string,
  readFileIfExists: (filePath: string) => Promise<string | null>,
): Promise<{ readonly port: number | null; readonly parseError: string | null }> {
  const raw = await readFileIfExists(configFilePath);
  if (raw === null || raw.trim().length === 0) return { port: null, parseError: null };
  try {
    const validated = SharedOverrideConfigSchema.safeParse(parseToml(raw));
    return { port: validated.success ? (validated.data.server?.port ?? null) : null, parseError: null };
  } catch (err: unknown) {
    return { port: null, parseError: err instanceof Error ? err.message : String(err) };
  }
}

function mergeRecordIntoMap(
  target: Map<string, string>,
  source: Readonly<Record<string, string>>,
): void {
  for (const [k, v] of Object.entries(source)) {
    target.set(k, v);
  }
}

/**
 * Applies systemd.exec(5) environment precedence: Environment= directives are
 * applied first, followed by EnvironmentFile= files (so keys present in an
 * EnvironmentFile override Environment=, while keys absent from the file come
 * from Environment=).
 */
async function collectLinuxUnitEnvironment(
  unitText: string,
  ctx: ServiceOpContext,
): Promise<{ readonly env: Readonly<Record<string, string>>; readonly recordedEnvFile: string | null }> {
  const directives = parseSystemdServiceDirectives(unitText);
  const inlineMap = new Map<string, string>();
  const envFiles: string[] = [];
  for (const item of directives) {
    if (item.kind === "env_inline") {
      if (item.raw.length === 0) inlineMap.clear();
      else mergeRecordIntoMap(inlineMap, parseSystemdInlineEnvironment(item.raw));
    } else if (item.path.length === 0) {
      envFiles.length = 0;
    } else {
      envFiles.push(item.path);
    }
  }
  const merged = new Map<string, string>(inlineMap);
  for (const filePath of envFiles) {
    const envText = await ctx.adapter.readFileIfExists(filePath);
    if (envText !== null) mergeRecordIntoMap(merged, parseSystemdEnvFile(envText));
  }
  const recordedEnvFile = envFiles.length > 0 ? (envFiles[envFiles.length - 1] ?? null) : null;
  return { env: Object.fromEntries(merged), recordedEnvFile };
}

export async function inspectInstalledServiceRuntime(
  ctx: ServiceOpContext,
): Promise<InstalledServiceRuntime> {
  const serviceText = await ctx.adapter.readFileIfExists(ctx.spec.paths.serviceFile);
  if (serviceText === null) {
    return {
      installed: await ctx.adapter.fileExists(ctx.spec.paths.serviceFile),
      recordedEnvFile: ctx.spec.paths.envFile,
      port: ctx.port,
      baseUrl: ctx.baseUrl,
      logDir: ctx.logDir,
      stateDir: null,
    };
  }

  let recordedEnvFile: string | null = null;
  let recordedEnv: Readonly<Record<string, string>>;
  if (ctx.spec.platform === "linux") {
    const collected = await collectLinuxUnitEnvironment(serviceText, ctx);
    recordedEnv = collected.env;
    recordedEnvFile = collected.recordedEnvFile;
  } else {
    recordedEnv = parseLaunchdPlistEnvironment(serviceText);
  }

  const ownPaths = resolveRuntimePaths({ env: recordedEnv, homeDir: ctx.homeDir });

  let effectivePort = ctx.port;
  if (!ctx.explicitPortOverride) {
    const tomlOutcome = await readTomlServerPort(ownPaths.configFile, (p) =>
      ctx.adapter.readFileIfExists(p),
    );
    const portRes = resolveRuntimePort({
      purpose: "connect",
      env: recordedEnv,
      paths: ownPaths,
      filePort: tomlOutcome.port,
    });
    effectivePort = portRes.ok ? portRes.port : ownPaths.defaultPort;
  }

  return {
    installed: true,
    recordedEnvFile,
    port: effectivePort,
    baseUrl: `http://${LOOPBACK_HOST}:${String(effectivePort)}`,
    logDir: ownPaths.logDir,
    stateDir: ownPaths.stateDir,
  };
}

export async function finalizeServiceStart(params: {
  readonly action: "install" | "restart";
  readonly ctx: ServiceOpContext;
  readonly manager: ServiceManagerKind;
  readonly command: string;
  readonly domain: string | null;
  readonly envFile?: string | null;
  readonly baseUrl: string;
  readonly port: number;
  readonly logDir: string;
  readonly previousPid: number | null;
  readonly deadlineMs: number;
  readonly readManagerState: () => Promise<ManagerRuntimeSnapshot>;
  readonly buildPostStart: (tailscaleHost: HealthTailscaleHostSnapshot | undefined) => Promise<{
    readonly lingerEnabled: boolean | null;
    readonly hints: readonly string[];
  }>;
}): Promise<ServiceOpResult<ServiceMutationOutput>> {
  const { action, ctx, manager, command, domain, envFile, baseUrl, port, logDir, previousPid, deadlineMs } = params;
  const ready = await waitForServiceReady({
    baseUrl, adapter: ctx.adapter, timeoutMs: ctx.timeoutMs, previousPid,
    readManagerState: params.readManagerState,
  });
  if (!ready.ready) {
    const fallbackVerb = action === "install" ? "become ready" : "recover";
    return buildNotReadyError(command, ready.reason ?? `health check did not ${fallbackVerb} within ${String(ctx.timeoutMs)}ms`, logDir, ready.failureKind);
  }
  const settledHealth = await settleInstalledTailscaleHost({
    baseUrl, adapter: ctx.adapter, initialHealth: ready.health, deadlineMs,
  });
  const post = await params.buildPostStart(settledHealth.tailscaleHost);
  return {
    ok: true,
    data: buildMutationOutput({
      action, ctx, manager, domain, port, logDir, installed: true,
      ...(envFile !== undefined ? { envFile } : {}),
      previousPid, health: settledHealth, lingerEnabled: post.lingerEnabled, hints: post.hints,
    }),
  };
}
