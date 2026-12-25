import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync, type Dirent } from "node:fs";
import { posix, resolve } from "node:path";
import {
  SECRET_LOCATIONS,
  readNonEmptyEnv,
  resolveEffectiveHomeDir,
  resolveRuntimePaths,
  resolveXdgConfigHome,
  resolveXdgDataHome,
} from "@orca-board/host-runtime";
import type { AgyRolePermissionPolicy, RenderRoleAssetsInput } from "./types.ts";

type SecretLocation = (typeof SECRET_LOCATIONS)[number];
type NamedSecretLocation = Extract<SecretLocation, { readonly kind: "file_name" }>;

const MAX_SYMLINK_HOPS = 16;
const ROLE_STAGED_SECRET_NAMES: readonly string[] = ["role-credential.json", "hook-credential.json"];

const EXPECTED_FS_ERROR_CODES = new Set<string>([
  "ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL", "EIO", "EBADF",
]);

const NON_PROJECT_PARENT_DIRS = new Set<string>([
  "/", "/Users", "/home", "/root", "/tmp", "/private", "/private/tmp",
  "/var", "/private/var", "/opt", "/usr", "/etc",
]);

const SKIP_REPO_DIRS = new Set<string>([
  ".git", "node_modules", ".pnpm-store", ".yarn", ".next", ".nuxt", ".svelte-kit",
  ".turbo", ".nx", ".cache", ".parcel-cache", ".vite", ".vitest-cache",
  "coverage", ".nyc_output", "dist", "build", "out", "target", "vendor",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".tox", ".gradle", ".dart_tool", "Pods", "DerivedData",
]);

const SKIP_AI_CONFIG_DIRS = new Set<string>([
  ".git", "node_modules", "projects", "todos", "shell-snapshots",
  "statsig", "telemetry", "ide", "debug", "cache", "tmp",
]);

interface BoundedScanSpec {
  readonly root: string;
  readonly maxDepth: number;
  readonly skipDirs: ReadonlySet<string>;
}

interface ScanQueueNode {
  readonly dir: string;
  readonly rel: string;
  readonly depth: number;
}

function isExpectedFsError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return typeof err.code === "string" && EXPECTED_FS_ERROR_CODES.has(err.code);
}

function tryFs<T>(op: () => T, fallback: T): T {
  try {
    return op();
  } catch (err: unknown) {
    if (isExpectedFsError(err)) return fallback;
    throw err;
  }
}

function cleanAbsPath(rawPath: string): string | null {
  if (rawPath.length === 0 || /[\0\r\n]/u.test(rawPath)) return null;
  const normalized = posix.resolve(resolve(rawPath));
  return normalized === "/" || normalized.startsWith("//") ? null : normalized;
}

function tryRealpath(targetPath: string): string | null {
  return tryFs(() => cleanAbsPath(realpathSync(targetPath)), null);
}

function tryLstatIsSymlink(targetPath: string): boolean {
  return tryFs(() => lstatSync(targetPath).isSymbolicLink(), false);
}

function tryReadLinkTarget(linkPath: string): string | null {
  return tryFs(() => cleanAbsPath(posix.resolve(posix.dirname(linkPath), readlinkSync(linkPath))), null);
}

function tryIsDirectory(targetPath: string): boolean {
  return tryFs(() => statSync(targetPath).isDirectory(), false);
}

function tryReadDir(dirPath: string): readonly Dirent[] {
  return tryFs(() => readdirSync(dirPath, { withFileTypes: true }), []);
}

function canonicalizeViaAncestor(cleanedPath: string): string | null {
  let parent = posix.dirname(cleanedPath);
  while (parent !== "/" && parent.length > 0) {
    const realParent = tryRealpath(parent);
    if (realParent !== null) {
      return realParent === parent ? null : cleanAbsPath(posix.join(realParent, cleanedPath.slice(parent.length)));
    }
    parent = posix.dirname(parent);
  }
  return null;
}

function recordExpandedPath(rawPath: string, out: Set<string>): void {
  const cleaned = cleanAbsPath(rawPath);
  if (cleaned === null) return;
  out.add(cleaned);
  const real = tryRealpath(cleaned);
  if (real !== null) {
    out.add(real);
    return;
  }
  const viaAncestor = canonicalizeViaAncestor(cleaned);
  if (viaAncestor !== null) out.add(viaAncestor);
}

function expandSecretTarget(rawPath: string, out: Set<string>): void {
  recordExpandedPath(rawPath, out);
  const seen = new Set<string>();
  let current = cleanAbsPath(rawPath);
  for (let hop = 0; hop < MAX_SYMLINK_HOPS && current !== null && !seen.has(current); hop += 1) {
    seen.add(current);
    if (!tryLstatIsSymlink(current)) break;
    const next = tryReadLinkTarget(current);
    if (next === null) break;
    recordExpandedPath(next, out);
    current = next;
  }
}

function isSecretFileName(fileName: string, namedRules: readonly NamedSecretLocation[]): boolean {
  const lower = fileName.toLowerCase();
  return namedRules.some((rule) => {
    const ruleName = rule.name.toLowerCase();
    const hit = rule.match === "exact" ? lower === ruleName : lower.startsWith(ruleName);
    return hit && !rule.except.some((ex) => ex.toLowerCase() === lower);
  });
}

function shouldDescendEntry(entry: Dirent, entryPath: string): boolean {
  return entry.isDirectory() || (entry.isSymbolicLink() && tryIsDirectory(entryPath));
}

interface TreeScanContext {
  readonly spec: BoundedScanSpec;
  readonly logicalRoot: string;
  readonly realRoot: string | null;
  readonly namedRules: readonly NamedSecretLocation[];
  readonly visitedRealDirs: Set<string>;
  readonly queue: ScanQueueNode[];
  readonly out: Set<string>;
}

function recordMatchedEntry(ctx: TreeScanContext, realDir: string | null, entryName: string, entryRel: string): void {
  expandSecretTarget(posix.join(ctx.logicalRoot, entryRel), ctx.out);
  if (ctx.realRoot !== null && ctx.realRoot !== ctx.logicalRoot) {
    expandSecretTarget(posix.join(ctx.realRoot, entryRel), ctx.out);
  }
  if (realDir !== null) expandSecretTarget(posix.join(realDir, entryName), ctx.out);
}

function enqueueChildDir(ctx: TreeScanContext, entry: Dirent, entryPath: string, entryRel: string, nextDepth: number): void {
  if (ctx.spec.skipDirs.has(entry.name) || !shouldDescendEntry(entry, entryPath)) return;
  const childKey = tryRealpath(entryPath) ?? entryPath;
  if (ctx.visitedRealDirs.has(childKey)) return;
  ctx.visitedRealDirs.add(childKey);
  ctx.queue.push({ dir: entryPath, rel: entryRel, depth: nextDepth });
}

function scanDirectoryNode(ctx: TreeScanContext, node: ScanQueueNode): void {
  const realDir = tryRealpath(node.dir);
  const canDescend = node.depth < ctx.spec.maxDepth;
  for (const entry of tryReadDir(node.dir)) {
    const entryRel = node.rel.length === 0 ? entry.name : posix.join(node.rel, entry.name);
    if (isSecretFileName(entry.name, ctx.namedRules)) recordMatchedEntry(ctx, realDir, entry.name, entryRel);
    if (canDescend) enqueueChildDir(ctx, entry, posix.join(ctx.logicalRoot, entryRel), entryRel, node.depth + 1);
  }
}

function scanBoundedTree(
  spec: BoundedScanSpec,
  namedRules: readonly NamedSecretLocation[],
  budget: { remainingDirs: number },
  out: Set<string>,
): void {
  const logicalRoot = cleanAbsPath(spec.root);
  if (logicalRoot === null || namedRules.length === 0) return;
  const realRoot = tryRealpath(logicalRoot);
  const ctx: TreeScanContext = {
    spec, logicalRoot, realRoot, namedRules, out,
    visitedRealDirs: new Set<string>([realRoot ?? logicalRoot]),
    queue: [{ dir: logicalRoot, rel: "", depth: 0 }],
  };
  while (ctx.queue.length > 0 && budget.remainingDirs > 0) {
    const node = ctx.queue.shift();
    if (node === undefined) break;
    budget.remainingDirs -= 1;
    scanDirectoryNode(ctx, node);
  }
}

function collectFixedHomeSecrets(
  cleanHome: string | null,
  xdgConfig: string | null,
  xdgData: string | null,
  out: Set<string>,
): void {
  for (const location of SECRET_LOCATIONS) {
    if (location.kind === "file_name") continue;
    if (cleanHome !== null) expandSecretTarget(posix.join(cleanHome, location.path), out);
    if (xdgConfig !== null && location.path.startsWith(".config/")) {
      expandSecretTarget(posix.join(xdgConfig, location.path.slice(".config/".length)), out);
    }
    if (xdgData !== null && location.path.startsWith(".local/share/")) {
      expandSecretTarget(posix.join(xdgData, location.path.slice(".local/share/".length)), out);
    }
  }
}

function collectStagedRoleSecrets(roleDirPath: string, namedRules: readonly NamedSecretLocation[], out: Set<string>): void {
  const cleanRoleDir = cleanAbsPath(roleDirPath);
  if (cleanRoleDir === null) return;
  for (const name of ROLE_STAGED_SECRET_NAMES) {
    if (namedRules.some((rule) => rule.match === "exact" && rule.name.toLowerCase() === name)) {
      expandSecretTarget(posix.join(cleanRoleDir, name), out);
    }
  }
}

function collectSiblingProjectSpecs(
  cleanCwd: string | null,
  realCwd: string | null,
  cleanHome: string | null,
  realHome: string | null,
): readonly BoundedScanSpec[] {
  const anchorCwd = realCwd ?? cleanCwd;
  if (anchorCwd === null) return [];
  const parentDir = posix.dirname(anchorCwd);
  if (NON_PROJECT_PARENT_DIRS.has(parentDir) || parentDir === cleanHome || parentDir === realHome) return [];
  return tryReadDir(parentDir).flatMap((entry) => {
    if (entry.name.startsWith(".") || SKIP_REPO_DIRS.has(entry.name)) return [];
    const candidate = posix.join(parentDir, entry.name);
    if (candidate === cleanCwd || candidate === realCwd) return [];
    if (!shouldDescendEntry(entry, candidate) || tryRealpath(candidate) === anchorCwd) return [];
    return [{ root: candidate, maxDepth: 2, skipDirs: SKIP_REPO_DIRS }];
  });
}

function buildTargetedConfigSpecs(
  env: NodeJS.ProcessEnv,
  cleanHome: string | null,
  xdgConfig: string | null,
  xdgData: string | null,
): readonly BoundedScanSpec[] {
  const runtimePaths = resolveRuntimePaths({ env });
  const rawDirs: readonly (string | null | undefined)[] = [
    cleanHome !== null ? posix.join(cleanHome, ".claude") : null,
    cleanHome !== null ? posix.join(cleanHome, ".local/share/claude-swap") : null,
    cleanHome !== null ? posix.join(cleanHome, ".claude-swap-backup") : null,
    cleanHome !== null ? posix.join(cleanHome, ".gemini") : null,
    readNonEmptyEnv(env, "CLAUDE_CONFIG_DIR"),
    runtimePaths.orcaHomeRoot !== null ? posix.join(runtimePaths.orcaHomeRoot, "claude") : null,
    runtimePaths.configDir,
    xdgData !== null ? posix.join(xdgData, "claude-swap") : null,
    xdgData !== null ? posix.join(xdgData, "antigravity-cli") : null,
    xdgConfig !== null ? posix.join(xdgConfig, "antigravity-cli") : null,
  ];
  const roots = new Set<string>();
  for (const dir of rawDirs) {
    const cleaned = dir !== undefined && dir !== null ? cleanAbsPath(dir) : null;
    if (cleaned !== null) roots.add(cleaned);
  }
  return [...roots].map((root) => ({ root, maxDepth: 4, skipDirs: SKIP_AI_CONFIG_DIRS }));
}

function collectAgySecretReadDenyRules(input: Pick<RenderRoleAssetsInput, "cwd" | "roleDirPath">): readonly string[] {
  const env = process.env;
  const cleanHome = cleanAbsPath(resolveEffectiveHomeDir(env));
  const realHome = cleanHome !== null ? tryRealpath(cleanHome) : null;
  const xdgConfig = cleanAbsPath(resolveXdgConfigHome({ env }));
  const xdgData = cleanAbsPath(resolveXdgDataHome({ env }));
  const cleanCwd = cleanAbsPath(input.cwd);
  const realCwd = cleanCwd !== null ? tryRealpath(cleanCwd) : null;
  const namedRules = SECRET_LOCATIONS.filter((loc): loc is NamedSecretLocation => loc.kind === "file_name");

  const secretPaths = new Set<string>();
  collectFixedHomeSecrets(cleanHome, xdgConfig, xdgData, secretPaths);
  collectStagedRoleSecrets(input.roleDirPath, namedRules, secretPaths);

  if (cleanCwd !== null) {
    scanBoundedTree({ root: cleanCwd, maxDepth: 12, skipDirs: SKIP_REPO_DIRS }, namedRules, { remainingDirs: 4000 }, secretPaths);
  }
  const siblingBudget = { remainingDirs: 500 };
  for (const spec of collectSiblingProjectSpecs(cleanCwd, realCwd, cleanHome, realHome)) {
    scanBoundedTree(spec, namedRules, siblingBudget, secretPaths);
  }
  scanBoundedTree({ root: input.roleDirPath, maxDepth: 4, skipDirs: SKIP_REPO_DIRS }, namedRules, { remainingDirs: 100 }, secretPaths);
  if (cleanHome !== null) {
    scanBoundedTree({ root: cleanHome, maxDepth: 0, skipDirs: SKIP_AI_CONFIG_DIRS }, namedRules, { remainingDirs: 1 }, secretPaths);
  }
  for (const spec of buildTargetedConfigSpecs(env, cleanHome, xdgConfig, xdgData)) {
    scanBoundedTree(spec, namedRules, { remainingDirs: 300 }, secretPaths);
  }

  return [...secretPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((target) => `read_file(${target})`);
}

export function buildAgyPermissions(
  policy: AgyRolePermissionPolicy,
  input: Pick<RenderRoleAssetsInput, "cwd" | "roleDirPath">,
): { readonly allow: readonly string[]; readonly deny: readonly string[] } {
  const workspaceWriteRules: string[] = [];
  if (policy.allowWorkspaceWrite) {
    const cleanCwd = cleanAbsPath(input.cwd);
    if (cleanCwd !== null) {
      workspaceWriteRules.push(`write_file(${cleanCwd})`);
      const realCwd = tryRealpath(cleanCwd);
      if (realCwd !== null && realCwd !== cleanCwd) workspaceWriteRules.push(`write_file(${realCwd})`);
    }
  }
  return {
    allow: [...workspaceWriteRules, ...policy.allow],
    deny: [...policy.deny, ...collectAgySecretReadDenyRules(input)],
  };
}
