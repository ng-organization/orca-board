import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { parseJson, type AiProgramEntry, type RoleEntry, type ToolPolicy } from "@orca-board/contract";
import { z } from "zod";
import { renderRoleLaunchAssets, type RenderedRoleLaunchAssets } from "./index.ts";

export type AgyVerdict = "allow" | "ask" | "deny";
export type AgyFileAction = "read_file" | "write_file";

const FAKE_SECRET = "fake-secret-for-1458-only\n";

const AGY_PROGRAM: AiProgramEntry = {
  id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy",
  modelVendorRules: { gemini: "google" }, statusReporting: "osc7501",
};

const CLAUDE_PROGRAM: AiProgramEntry = {
  id: "claude_code", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code",
  modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501",
};

export const AgySettingsSchema = z.looseObject({
  agentMode: z.enum(["", "accept-edits", "auto", "plan"]),
  toolPermission: z.enum(["request-review", "proceed-in-sandbox", "always-proceed", "strict"]),
  allowNonWorkspaceAccess: z.boolean().optional(),
  enableTerminalSandbox: z.boolean().optional(),
  trustedWorkspaces: z.array(z.string()).optional(),
  permissions: z.object({ allow: z.array(z.string()), deny: z.array(z.string()), ask: z.array(z.string()).default([]) }),
});

export type AgySettings = z.infer<typeof AgySettingsSchema>;

const ClaudeSettingsSchema = z.object({ permissions: z.object({ deny: z.array(z.string()) }) });

function unsupportedRule(rule: string, detail: string): Error {
  return new Error(`Unsupported rule ${rule}: ${detail}`);
}

function splitAgyRule(rule: string): { readonly action: string; readonly target: string } {
  const groups = /^(?<action>command|unsandboxed|read_file|write_file|read_url|execute_url|download_url|mcp)\((?<target>.+)\)$/u.exec(rule)?.groups;
  const action = groups?.["action"];
  const target = groups?.["target"];
  if (action === undefined || target === undefined) throw unsupportedRule(rule, "invalid action(target) syntax");
  return { action, target };
}

function isLiteralPathOnDisk(targetPath: string): boolean {
  if (/[*?]/u.test(targetPath)) return false;
  try {
    lstatSync(targetPath);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

function hasInvalidPathSegments(trimmed: string): boolean {
  return trimmed !== "/" && trimmed.slice(1).split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

function parseAgyFileTarget(target: string, rule: string): (filePath: string) => boolean {
  if (target === "*") return () => true;
  if (target.startsWith("~") || target.startsWith("regex:")) {
    throw unsupportedRule(rule, "agy file rules do not support ~, wildcards, or regex:");
  }
  if (!target.startsWith("/") || target.startsWith("//")) {
    throw unsupportedRule(rule, "agy file rules require a single-slash absolute path");
  }
  const trimmed = target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target;
  if (hasInvalidPathSegments(trimmed)) throw unsupportedRule(rule, "path contains empty, ., or .. segments");
  if (/[*?[\]{}!]/u.test(trimmed) && !isLiteralPathOnDisk(trimmed)) {
    throw unsupportedRule(rule, "agy file rules do not support ~, wildcards, or regex:");
  }
  return (filePath: string): boolean => {
    const resolved = posix.resolve(filePath);
    return trimmed === "/" || resolved === trimmed || resolved.startsWith(`${trimmed}/`);
  };
}

interface ParsedAgyFileRule {
  readonly raw: string;
  readonly action: AgyFileAction;
  readonly matches: (filePath: string) => boolean;
}

function parseAgyFileRules(rules: readonly string[]): readonly ParsedAgyFileRule[] {
  return rules.flatMap((raw) => {
    const { action, target } = splitAgyRule(raw);
    if (action !== "read_file" && action !== "write_file") return [];
    return [{ raw, action, matches: parseAgyFileTarget(target, raw) }];
  });
}

function ruleAppliesTo(ruleAction: AgyFileAction, requested: AgyFileAction, tier: "allow" | "ask" | "deny"): boolean {
  if (ruleAction === requested) return true;
  if (tier === "allow") return ruleAction === "write_file" && requested === "read_file";
  if (tier === "deny") return ruleAction === "read_file" && requested === "write_file";
  return false;
}

function matchingFileRules(
  rules: readonly ParsedAgyFileRule[], action: AgyFileAction, tier: "allow" | "ask" | "deny", targetPath: string,
): readonly string[] {
  return rules.filter((rule) => ruleAppliesTo(rule.action, action, tier) && rule.matches(targetPath)).map((rule) => rule.raw);
}

function extractAddDirs(cliArgs: readonly string[]): readonly string[] {
  return cliArgs.flatMap((arg, idx) => (arg === "--add-dir" && cliArgs[idx + 1] !== undefined ? [posix.resolve(cliArgs[idx + 1] ?? "")] : []));
}

function fallbackAgyVerdict(settings: AgySettings, inWorkspace: boolean, action: AgyFileAction): AgyVerdict {
  if (inWorkspace) {
    if (action === "read_file") return "allow";
    return settings.agentMode === "accept-edits" || settings.agentMode === "auto" ? "allow" : "ask";
  }
  if (settings.allowNonWorkspaceAccess === false) return "ask";
  if (settings.agentMode === "auto" && action === "read_file") return "allow";
  return settings.toolPermission === "always-proceed" ? "allow" : "ask";
}

export function judgeAgySettings(
  settings: AgySettings, workspaceRoots: readonly string[], action: AgyFileAction, targetPath: string,
): AgyVerdict {
  const allowRules = parseAgyFileRules(settings.permissions.allow);
  const askRules = parseAgyFileRules(settings.permissions.ask);
  const denyRules = parseAgyFileRules(settings.permissions.deny);
  if (matchingFileRules(denyRules, action, "deny", targetPath).length > 0) return "deny";
  if (matchingFileRules(askRules, action, "ask", targetPath).length > 0) return "ask";
  if (settings.toolPermission === "strict") return "ask";
  if (matchingFileRules(allowRules, action, "allow", targetPath).length > 0) return "allow";
  const resolved = posix.resolve(targetPath);
  const inWorkspace = workspaceRoots.some((root) => root === "/" || resolved === root || resolved.startsWith(`${root}/`));
  return fallbackAgyVerdict(settings, inWorkspace, action);
}

export function judgeRenderedAgy(
  rendered: RenderedRoleLaunchAssets, cwd: string, action: AgyFileAction, targetPath: string,
): AgyVerdict {
  const settings = parseJson(rendered.settingsJson, AgySettingsSchema);
  return judgeAgySettings(settings, [posix.resolve(cwd), ...extractAddDirs(rendered.cliArgs)], action, targetPath);
}

export function agyCoveringDenyRules(rendered: RenderedRoleLaunchAssets, targetPath: string): readonly string[] {
  const settings = parseJson(rendered.settingsJson, AgySettingsSchema);
  parseAgyFileRules(settings.permissions.allow);
  parseAgyFileRules(settings.permissions.ask);
  return matchingFileRules(parseAgyFileRules(settings.permissions.deny), "read_file", "deny", targetPath);
}

function claudeClassToRegExp(charClass: string, rule: string): string {
  if (/^\[[!^]/u.test(charClass) || /[*?]/u.test(charClass)) throw unsupportedRule(rule, "unsupported bracket expression");
  if (charClass.includes("\\") || new RegExp(charClass, "i").test("/")) throw unsupportedRule(rule, "invalid bracket range");
  return charClass;
}

function claudeSegmentToRegExp(segment: string, rule: string): string {
  return segment.split(/(\[[^\]]+\])/u).map((part) => {
    if (/^\[[^\]]+\]$/u.test(part)) return claudeClassToRegExp(part, rule);
    if (!/^(?:[\w .~-]|\*(?!\*))*$/u.test(part)) throw unsupportedRule(rule, "unsupported wildcard syntax");
    return part.replaceAll(".", String.raw`\.`).replaceAll("*", "[^/]*");
  }).join("");
}

export function claudeDenyMatches(deny: readonly string[], home: string, targetPath: string): boolean {
  return deny.some((rule) => {
    if (/^(?:Grep|Glob)\(/u.test(rule)) throw unsupportedRule(rule, "Grep/Glob cannot deny path reads");
    if (!rule.startsWith("Read")) return false;
    const pattern = /^Read\((?<pattern>.+)\)$/u.exec(rule)?.groups?.["pattern"];
    if (pattern === undefined || (!pattern.startsWith("~/") && !pattern.startsWith("//"))) {
      throw unsupportedRule(rule, "Claude Read rule must start with ~/ or //");
    }
    const absolute = pattern.startsWith("~/") ? `${home}/${pattern.slice(2)}` : pattern.slice(1);
    const body = absolute.slice(1).replace(/\/(?:\*\*)?$/u, "").split("/")
      .map((seg) => (seg === "**" ? "(?:[^/]+/)*" : `${claudeSegmentToRegExp(seg, rule)}/`)).join("");
    return new RegExp(`^/${body}`, "i").test(`${targetPath}/`);
  });
}

export interface TempWorld {
  readonly root: string;
  readonly home: string;
  readonly cwd: string;
  readonly otherRepo: string;
  readonly outside: string;
  readonly roleDir: string;
  readonly movedClaudeDir: string;
  readonly movedOrcaHome: string;
  readonly touch: (...paths: readonly string[]) => void;
  readonly renderAgy: (toolPolicy: ToolPolicy, overrides?: { readonly cwd?: string; readonly roleDirPath?: string }) => RenderedRoleLaunchAssets;
  readonly renderClaudeDeny: (toolPolicy: ToolPolicy) => readonly string[];
}

type EnvKey = "HOME" | "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME" | "XDG_CACHE_HOME" | "CLAUDE_CONFIG_DIR" | "ORCA_HOME";

const ISOLATED_ENV_KEYS: readonly EnvKey[] = [
  "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "CLAUDE_CONFIG_DIR", "ORCA_HOME",
];

function clearEnvKey(key: EnvKey): void {
  if (key === "HOME") delete process.env["HOME"];
  else if (key === "XDG_CONFIG_HOME") delete process.env["XDG_CONFIG_HOME"];
  else if (key === "XDG_DATA_HOME") delete process.env["XDG_DATA_HOME"];
  else if (key === "XDG_STATE_HOME") delete process.env["XDG_STATE_HOME"];
  else if (key === "XDG_CACHE_HOME") delete process.env["XDG_CACHE_HOME"];
  else if (key === "CLAUDE_CONFIG_DIR") delete process.env["CLAUDE_CONFIG_DIR"];
  else delete process.env["ORCA_HOME"];
}

function writeEnvKey(key: EnvKey, val: string | undefined): void {
  if (val !== undefined) process.env[key] = val;
  else clearEnvKey(key);
}

function makeRoleEntry(program: AiProgramEntry, model: string, toolPolicy: ToolPolicy): RoleEntry {
  return {
    id: `role_${toolPolicy}`, layer: 2, displayName: `Role ${toolPolicy}`, summary: `Role using ${toolPolicy}.`,
    invocation: "cli", aiProgram: program.id, model, canSpawnChildren: false, mustDifferVendorFrom: [],
    escalateQuestionsToParent: false, toolPolicy, charter: `# Charter ${toolPolicy}`,
  };
}

function createWorldDirs(root: string): Omit<TempWorld, "touch" | "renderAgy" | "renderClaudeDeny"> {
  const home = join(root, "home");
  const cwd = join(home, "project/repo");
  const otherRepo = join(home, "project/other");
  const outside = join(root, "outside");
  const roleDir = join(root, "orca-role.fake");
  const movedClaudeDir = join(outside, "claude-account-2");
  const movedOrcaHome = join(outside, "orca-home");
  for (const dir of [home, cwd, otherRepo, outside, roleDir, movedClaudeDir, movedOrcaHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root, home, cwd, otherRepo, outside, roleDir, movedClaudeDir, movedOrcaHome };
}

function applyIsolatedEnv(home: string): ReadonlyMap<EnvKey, string | undefined> {
  const saved = new Map<EnvKey, string | undefined>(ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]));
  writeEnvKey("HOME", home);
  writeEnvKey("XDG_CONFIG_HOME", join(home, ".config"));
  writeEnvKey("XDG_DATA_HOME", join(home, ".local/share"));
  writeEnvKey("XDG_STATE_HOME", join(home, ".local/state"));
  writeEnvKey("XDG_CACHE_HOME", join(home, ".cache"));
  writeEnvKey("CLAUDE_CONFIG_DIR", undefined);
  writeEnvKey("ORCA_HOME", undefined);
  return saved;
}

export function withTempWorld<T>(run: (world: TempWorld) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1458-")));
  const dirs = createWorldDirs(root);
  const saved = applyIsolatedEnv(dirs.home);
  try {
    return run({
      ...dirs,
      touch: (...paths) => {
        for (const filePath of paths) {
          mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
          writeFileSync(filePath, FAKE_SECRET, { mode: 0o600 });
        }
      },
      renderAgy: (toolPolicy, overrides) => {
        const targetRoleDir = overrides?.roleDirPath ?? dirs.roleDir;
        return renderRoleLaunchAssets({
          role: makeRoleEntry(AGY_PROGRAM, "gemini-4-neon-high", toolPolicy), program: AGY_PROGRAM,
          roleDirPath: targetRoleDir, settingsFilePath: join(targetRoleDir, "role-settings.json"), cwd: overrides?.cwd ?? dirs.cwd,
        });
      },
      renderClaudeDeny: (toolPolicy) => {
        const assets = renderRoleLaunchAssets({
          role: makeRoleEntry(CLAUDE_PROGRAM, "claude-opus-5-5", toolPolicy), program: CLAUDE_PROGRAM,
          roleDirPath: dirs.roleDir, settingsFilePath: join(dirs.roleDir, "role-settings.json"), cwd: dirs.cwd,
        });
        return parseJson(assets.settingsJson, ClaudeSettingsSchema).permissions.deny;
      },
    });
  } finally {
    for (const [key, val] of saved) writeEnvKey(key, val);
    rmSync(root, { recursive: true, force: true });
  }
}

export function makeAgySettings(partial: {
  readonly agentMode?: AgySettings["agentMode"];
  readonly toolPermission?: AgySettings["toolPermission"];
  readonly allowNonWorkspaceAccess?: boolean;
  readonly allow?: readonly string[];
  readonly ask?: readonly string[];
  readonly deny?: readonly string[];
}): AgySettings {
  return {
    agentMode: partial.agentMode ?? "",
    toolPermission: partial.toolPermission ?? "request-review",
    ...(partial.allowNonWorkspaceAccess !== undefined ? { allowNonWorkspaceAccess: partial.allowNonWorkspaceAccess } : {}),
    permissions: { allow: [...(partial.allow ?? [])], ask: [...(partial.ask ?? [])], deny: [...(partial.deny ?? [])] },
  };
}
