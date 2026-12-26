import { existsSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { LOCAL_MACHINE_CODE, parseJson, type MachineCode, type SlashCommand } from "@orca-board/contract";
import { z } from "zod";
import { assembleAgySlashCommands, extractSkillFrontmatterBlock, type RawAgySkillEntry } from "./agy-skill-frontmatter.ts";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import type { HerdrClientPort, HerdrExecResult } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

const MAX_FRONTMATTER_READ_BYTES = 16 * 1024;
const MAX_SKILLS_JSON_BYTES = 1024 * 1024;
const MAX_SKILL_ROOT_ENTRIES = 2000;
const IGNORED_FS_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

export interface ProbeAgySlashCommandsOptions {
  readonly herdrClient: HerdrClientPort;
  readonly machineName: string | null;
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly timeoutSeconds: number;
  readonly homeDir?: string;
  readonly logger: ServerLogger;
}

export type ProbeAgySlashCommandsResult =
  | { readonly ok: true; readonly commands: readonly SlashCommand[] }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | { readonly ok: false; readonly code: "SLASH_COMMANDS_UNAVAILABLE"; readonly reason: string };

const RemoteAgySkillsPayloadSchema = z.object({
  home: z.string(),
  skills: z.array(z.object({ fallbackName: z.string(), frontmatter: z.string() })),
});

const SkillsJsonEntrySchema = z.union([
  z.string(),
  z.looseObject({ path: z.string().optional(), enabled: z.boolean().optional(), disabled: z.boolean().optional() }),
]);

const SkillsJsonObjectSchema = z.looseObject({
  entries: z.array(SkillsJsonEntrySchema).optional(),
  skills: z.array(SkillsJsonEntrySchema).optional(),
  paths: z.array(SkillsJsonEntrySchema).optional(),
});

export const REMOTE_AGY_SKILLS_PY = [
  "import json,os,re,sys",
  "cwd=os.path.abspath(sys.argv[1]) if len(sys.argv)>1 and sys.argv[1] else os.getcwd();home=os.path.expanduser('~')",
  "FM_RE=re.compile(r'^---[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n---[ \\t]*(?:\\r?\\n|$)');EMPTY_RE=re.compile(r'^---[ \\t]*\\r?\\n---[ \\t]*(?:\\r?\\n|$)')",
  "def wdirs(start,h):",
  " rh=os.path.abspath(h);chain=[];cur=os.path.abspath(start)",
  " for _ in range(64):",
  "  chain.append(cur)",
  "  if os.path.exists(os.path.join(cur,'.git')): return chain",
  "  if cur==rh: break",
  "  par=os.path.dirname(cur)",
  "  if par==cur or par==rh: break",
  "  cur=par",
  " return [os.path.abspath(start)]",
  "def reg_dirs(h):",
  " cfg=os.path.join(h,'.gemini','config');p=os.path.join(cfg,'skills.json')",
  " try:",
  "  if not os.path.isfile(p) or os.path.getsize(p)>1048576: return []",
  "  with open(p,'r',encoding='utf-8') as f: d=json.load(f)",
  " except Exception: return []",
  " items=d if isinstance(d,list) else (d.get('entries') or d.get('skills') or d.get('paths') or []) if isinstance(d,dict) else []",
  " out=[]",
  " for it in (items if isinstance(items,list) else []):",
  "  raw=it if isinstance(it,str) else (it.get('path') or '') if isinstance(it,dict) and it.get('enabled') is not False and it.get('disabled') is not True else ''",
  "  if not isinstance(raw,str) or not raw.strip(): continue",
  "  s=raw.strip();out.append(h if s=='~' else os.path.join(h,s[2:]) if s.startswith('~/') else (s if os.path.isabs(s) else os.path.join(cfg,s)))",
  " return out",
  "roots=[os.path.join(w,*rel) for w in wdirs(cwd,home) for rel in (('.agents','skills'),('.agent','skills'),('.gemini','antigravity-cli','skills'),('.gemini','skills'))]",
  "roots.append(os.path.join(home,'.gemini','config','skills'));roots.extend(reg_dirs(home))",
  "roots.extend([os.path.join(home,*rel) for rel in (('.gemini','antigravity-cli','skills'),('.gemini','antigravity','skills'),('.gemini','skills'),('.agents','skills'),('.agent','skills'))])",
  "def read_fm(md):",
  " try:",
  "  with open(md,'rb') as f: txt=f.read(16384).decode('utf-8','replace').lstrip('\\ufeff')",
  " except OSError: return None",
  " return '' if EMPTY_RE.match(txt) else (FM_RE.match(txt).group(1) if FM_RE.match(txt) else None)",
  "skills=[];seen_dirs=set()",
  "for r in roots:",
  " if r in seen_dirs or not os.path.isdir(r): continue",
  " seen_dirs.add(r);direct=os.path.join(r,'SKILL.md')",
  " if os.path.isfile(direct):",
  "  fm=read_fm(direct)",
  "  if fm is not None: skills.append({'fallbackName':os.path.basename(r.rstrip('/\\\\')),'frontmatter':fm})",
  " try: names=sorted(os.listdir(r))[:2000]",
  " except OSError: continue",
  " for nm in names:",
  "  sd=os.path.join(r,nm);md=os.path.join(sd,'SKILL.md')",
  "  if os.path.isdir(sd) and os.path.isfile(md):",
  "   fm=read_fm(md)",
  "   if fm is not None: skills.append({'fallbackName':nm,'frontmatter':fm})",
  "sys.stdout.write(json.dumps({'home':home,'skills':skills}))",
].join("\n");

function isIgnorableFsError(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && IGNORED_FS_CODES.has(err.code);
}

export function resolveWorkspaceChain(cwd: string, home: string): readonly string[] {
  const start = resolve(cwd);
  const resolvedHome = resolve(home);
  const chain: string[] = [];
  let cur = start;
  for (let depth = 0; depth < 64; depth += 1) {
    chain.push(cur);
    if (existsSync(join(cur, ".git"))) return chain;
    if (cur === resolvedHome) break;
    const parent = dirname(cur);
    if (parent === cur || parent === resolvedHome) break;
    cur = parent;
  }
  return [start];
}

async function statRegularFileSize(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : null;
  } catch (err: unknown) {
    if (isIgnorableFsError(err)) return null;
    throw err;
  }
}

function expandRegisteredSkillPath(rawPath: string, home: string, configDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(home, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(configDir, trimmed);
}

function extractEntriesFromSkillsJson(parsed: unknown): readonly z.infer<typeof SkillsJsonEntrySchema>[] {
  const asArray = z.array(SkillsJsonEntrySchema).safeParse(parsed);
  if (asArray.success) return asArray.data;
  const asObj = SkillsJsonObjectSchema.safeParse(parsed);
  return asObj.success ? (asObj.data.entries ?? asObj.data.skills ?? asObj.data.paths ?? []) : [];
}

function entryRawPath(item: z.infer<typeof SkillsJsonEntrySchema>): string {
  if (typeof item === "string") return item;
  return item.enabled !== false && item.disabled !== true ? (item.path ?? "") : "";
}

async function readRegisteredSkillDirs(home: string): Promise<readonly string[]> {
  const configDir = join(home, ".gemini", "config");
  const skillsJsonPath = join(configDir, "skills.json");
  const fileSize = await statRegularFileSize(skillsJsonPath);
  if (fileSize === null || fileSize > MAX_SKILLS_JSON_BYTES) return [];
  let raw: string;
  try {
    raw = await readFile(skillsJsonPath, "utf8");
  } catch (err: unknown) {
    if (isIgnorableFsError(err)) return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = parseJson(raw, z.unknown());
  } catch (err: unknown) {
    if (err instanceof Error) return [];
    throw err;
  }
  return extractEntriesFromSkillsJson(parsed)
    .map(entryRawPath)
    .filter((rawPath) => rawPath.trim().length > 0)
    .map((rawPath) => expandRegisteredSkillPath(rawPath, home, configDir));
}

async function buildOrderedSkillRoots(cwd: string, home: string): Promise<readonly string[]> {
  const roots: string[] = [];
  for (const workDir of resolveWorkspaceChain(cwd, home)) {
    roots.push(
      join(workDir, ".agents", "skills"), join(workDir, ".agent", "skills"),
      join(workDir, ".gemini", "antigravity-cli", "skills"), join(workDir, ".gemini", "skills"),
    );
  }
  roots.push(join(home, ".gemini", "config", "skills"), ...(await readRegisteredSkillDirs(home)));
  roots.push(
    join(home, ".gemini", "antigravity-cli", "skills"), join(home, ".gemini", "antigravity", "skills"),
    join(home, ".gemini", "skills"), join(home, ".agents", "skills"), join(home, ".agent", "skills"),
  );
  return roots;
}

async function readSkillFrontmatterFile(mdPath: string): Promise<string | null> {
  if ((await statRegularFileSize(mdPath)) === null) return null;
  let handle;
  try {
    handle = await open(mdPath, "r");
    const buf = Buffer.alloc(MAX_FRONTMATTER_READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_FRONTMATTER_READ_BYTES, 0);
    return extractSkillFrontmatterBlock(buf.subarray(0, bytesRead).toString("utf8"));
  } catch (err: unknown) {
    if (isIgnorableFsError(err) || (err instanceof Error && "code" in err && err.code === "EISDIR")) return null;
    throw err;
  } finally {
    await handle?.close();
  }
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch (err: unknown) {
    if (isIgnorableFsError(err)) return false;
    throw err;
  }
}

async function collectSkillsInRoot(rootDir: string, out: RawAgySkillEntry[]): Promise<void> {
  if (!(await isDirectoryPath(rootDir))) return;
  const directFrontmatter = await readSkillFrontmatterFile(join(rootDir, "SKILL.md"));
  if (directFrontmatter !== null) out.push({ fallbackName: basename(rootDir), frontmatter: directFrontmatter });
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err: unknown) {
    if (isIgnorableFsError(err)) return;
    throw err;
  }
  const sortedNames = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_SKILL_ROOT_ENTRIES);
  for (const name of sortedNames) {
    const childDir = join(rootDir, name);
    if (!(await isDirectoryPath(childDir))) continue;
    const frontmatter = await readSkillFrontmatterFile(join(childDir, "SKILL.md"));
    if (frontmatter !== null) out.push({ fallbackName: name, frontmatter });
  }
}

async function scanLocalAgySlashCommands(options: ProbeAgySlashCommandsOptions): Promise<ProbeAgySlashCommandsResult> {
  const effectiveHome = options.homeDir ?? process.env["HOME"] ?? process.env["USERPROFILE"] ?? homedir();
  const seenRoots = new Set<string>();
  const rawSkills: RawAgySkillEntry[] = [];
  for (const rootDir of await buildOrderedSkillRoots(options.cwd, effectiveHome)) {
    if (seenRoots.has(rootDir)) continue;
    seenRoots.add(rootDir);
    await collectSkillsInRoot(rootDir, rawSkills);
  }
  return { ok: true, commands: assembleAgySlashCommands({ rawSkills, homeDirs: [effectiveHome, options.homeDir], cwd: options.cwd }) };
}

function mapRemoteExecThrow(err: unknown, machineCode: MachineCode, logger: ServerLogger): ProbeAgySlashCommandsResult {
  const kind = extractHerdrRpcErrorKind(err);
  if (kind === "unreachable" || (kind === "not_found" && machineCode !== LOCAL_MACHINE_CODE)) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode };
  }
  if (kind === "spawn_failed") {
    logger.warn("agy_slash_commands_probe_spawn_failed", { machineCode });
    return { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "python3_not_found" };
  }
  logger.warn("agy_slash_commands_probe_exec_failed", { machineCode, error: err });
  return { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "exec_failed" };
}

async function scanRemoteAgySlashCommands(options: ProbeAgySlashCommandsOptions): Promise<ProbeAgySlashCommandsResult> {
  let execResult: HerdrExecResult;
  try {
    execResult = await options.herdrClient.execOnMachine({
      machineName: options.machineName ?? options.machineCode,
      ...(options.machineName === null ? { onLocalCore: true } : {}),
      machineCode: options.machineCode, dedicated: true,
      argv: ["python3", "-c", REMOTE_AGY_SKILLS_PY, options.cwd], cwd: options.cwd, timeoutSeconds: options.timeoutSeconds, // STOPGAP(#1706)
    });
  } catch (err: unknown) {
    return mapRemoteExecThrow(err, options.machineCode, options.logger);
  }
  if (execResult.timed_out) {
    options.logger.warn("agy_slash_commands_probe_timed_out", { machineCode: options.machineCode });
    return { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "probe_timed_out" };
  }
  if (execResult.code !== 0) {
    options.logger.warn("agy_slash_commands_probe_nonzero_exit", { machineCode: options.machineCode, exitCode: execResult.code ?? null });
    return { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "probe_exited_nonzero" };
  }
  try {
    const payload = parseJson(execResult.stdout.toString("utf8"), RemoteAgySkillsPayloadSchema);
    return { ok: true, commands: assembleAgySlashCommands({ rawSkills: payload.skills, homeDirs: [payload.home, options.homeDir], cwd: options.cwd }) };
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    options.logger.warn("agy_slash_commands_probe_unreadable_output", { machineCode: options.machineCode, error: err });
    return { ok: false, code: "SLASH_COMMANDS_UNAVAILABLE", reason: "unreadable_probe_output" };
  }
}

export function probeAgySlashCommands(options: ProbeAgySlashCommandsOptions): Promise<ProbeAgySlashCommandsResult> {
  if (options.machineCode === LOCAL_MACHINE_CODE && options.machineName === null) {
    return scanLocalAgySlashCommands(options);
  }
  return scanRemoteAgySlashCommands(options);
}
