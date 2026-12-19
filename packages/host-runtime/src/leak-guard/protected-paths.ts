import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  OWNER_QUOTE_EXCLUDE_FILE_NAME,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  resolvePrivateGitleaksConfigFile,
  type ResolvedInstallPaths,
  type ResolvedRuntimePaths,
} from "../paths/data-locations.ts";
import { assertNotOwnerCopyInIsolatedRun, canonicalizePath } from "../paths/owner-copy.ts";

function tryLstat(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function isManagedOrcaLauncherFile(launcherFile: string, installRoot: string): boolean {
  const info = tryLstat(launcherFile);
  if (info === null) {
    return false;
  }
  const roots = [resolve(installRoot), canonicalizePath(installRoot), installRoot];
  if (info.isSymbolicLink()) {
    const linkTarget = readlinkSync(launcherFile);
    const resolvedLink = resolve(launcherFile, "..", linkTarget);
    return roots.some((r) => linkTarget.includes(r) || resolvedLink.startsWith(`${r}${sep}`));
  }
  if (!info.isFile() || info.size > 65_536) {
    return false;
  }
  const raw = readFileSync(launcherFile);
  if (raw.includes(0)) {
    return false;
  }
  const text = raw.toString("utf8");
  return roots.some((r) => text.includes(r));
}

export function collectProtectedLeakGuardPaths(
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): { readonly displayList: readonly string[]; readonly protectedSet: ReadonlySet<string> } {
  const displayList = [
    join(installPaths.binDir, "git"),
    join(installPaths.binDir, "gh"),
    installPaths.shimsDir,
    join(rt.configDir, PRIVATE_GITLEAKS_CONFIG_FILE_NAME),
    join(rt.configDir, OWNER_QUOTE_EXCLUDE_FILE_NAME),
  ];
  const extraPrivate = resolvePrivateGitleaksConfigFile({ env, homeDir });
  const protectedSet = new Set<string>(
    [...displayList, extraPrivate].flatMap((p) => [resolve(p), canonicalizePath(p)]),
  );
  return { displayList, protectedSet };
}

function expandPathForms(targetPath: string): readonly string[] {
  const abs = resolve(targetPath);
  const canon = canonicalizePath(targetPath);
  return abs === canon ? [abs] : [abs, canon];
}

export function isExactProtectedPath(
  targetPath: string,
  protectedSet: ReadonlySet<string>,
): boolean {
  const candidates = new Set(expandPathForms(targetPath));
  for (const prot of protectedSet) {
    if (expandPathForms(prot).some((form) => candidates.has(form))) return true;
  }
  return false;
}

export function isSameOrParentOfProtectedPath(
  targetPath: string,
  protectedSet: ReadonlySet<string>,
): boolean {
  const candidates = expandPathForms(targetPath);
  const protectedForms = [...protectedSet].flatMap(expandPathForms);
  return candidates.some((cand) =>
    protectedForms.some(
      (prot) => cand === prot || prot.startsWith(`${cand}${sep}`) || cand.startsWith(`${prot}${sep}`),
    ),
  );
}

function cleanDirectoryChildrenPreservingProtected(
  dirPath: string,
  protectedSet: ReadonlySet<string>,
  skipBasenames?: ReadonlySet<string>,
): void {
  for (const child of readdirSync(dirPath)) {
    if (skipBasenames?.has(child) === true) {
      continue;
    }
    const childPath = join(dirPath, child);
    if (isExactProtectedPath(childPath, protectedSet)) {
      continue;
    }
    if (isSameOrParentOfProtectedPath(childPath, protectedSet)) {
      removeTreePreservingProtectedPaths(childPath, protectedSet);
    } else {
      assertNotOwnerCopyInIsolatedRun({ files: [childPath] });
      rmSync(childPath, { recursive: true, force: true });
    }
  }
}

export function removeTreePreservingProtectedPaths(
  dirPath: string,
  protectedSet: ReadonlySet<string>,
  skipBasenames?: ReadonlySet<string>,
): void {
  const info = tryLstat(dirPath);
  if (info === null || isExactProtectedPath(dirPath, protectedSet)) {
    return;
  }
  assertNotOwnerCopyInIsolatedRun({ dirs: [dirPath] });
  if (info.isSymbolicLink()) {
    if (isSameOrParentOfProtectedPath(dirPath, protectedSet)) {
      if (existsSync(dirPath) && statSync(dirPath).isDirectory()) {
        cleanDirectoryChildrenPreservingProtected(dirPath, protectedSet, skipBasenames);
      }
      return;
    }
    rmSync(dirPath, { force: true });
    return;
  }
  if (!info.isDirectory()) {
    if (!isSameOrParentOfProtectedPath(dirPath, protectedSet)) {
      rmSync(dirPath, { force: true });
    }
    return;
  }
  cleanDirectoryChildrenPreservingProtected(dirPath, protectedSet, skipBasenames);
  if (
    readdirSync(dirPath).length === 0 &&
    !isSameOrParentOfProtectedPath(dirPath, protectedSet)
  ) {
    rmSync(dirPath, { recursive: true, force: true });
  }
}

export function collectUninstallTargetPreviewPaths(
  installPaths: ResolvedInstallPaths,
  rt: ResolvedRuntimePaths,
  purge: boolean,
): readonly string[] {
  const base = [installPaths.installRoot, installPaths.launcherFile];
  if (!purge) {
    return base;
  }
  const unique = new Set<string>([
    ...base,
    rt.configFile,
    rt.credentialsFile,
    rt.dbFile,
    rt.backupsDir,
    rt.logDir,
    rt.stateDir,
    rt.dataDir,
    rt.configDir,
  ]);
  return [...unique];
}

export function removeManagedInstallEntries(
  installRoot: string,
  protectedSet: ReadonlySet<string>,
  managedEntries: readonly string[],
): void {
  if (!existsSync(installRoot)) return;
  assertNotOwnerCopyInIsolatedRun({ dirs: [installRoot] });
  for (const entry of managedEntries) {
    const full = join(installRoot, entry);
    if (!existsSync(full) || isSameOrParentOfProtectedPath(full, protectedSet)) continue;
    rmSync(full, { recursive: true, force: true });
  }
  if (
    existsSync(installRoot) &&
    readdirSync(installRoot).length === 0 &&
    !isSameOrParentOfProtectedPath(installRoot, protectedSet)
  ) {
    rmSync(installRoot, { recursive: true, force: true });
  }
}

export function purgeNonProtectedDataHoldingLock(
  rt: ResolvedRuntimePaths,
  protectedSet: ReadonlySet<string>,
  stateLockBasenames: ReadonlySet<string>,
): void {
  for (const file of [rt.dbFile, `${rt.dbFile}-wal`, `${rt.dbFile}-shm`]) {
    if (existsSync(file) && !isExactProtectedPath(file, protectedSet)) {
      assertNotOwnerCopyInIsolatedRun({ files: [file] });
      rmSync(file, { force: true });
    }
  }
  for (const dir of [rt.backupsDir, rt.logDir, rt.dataDir, rt.configDir]) {
    removeTreePreservingProtectedPaths(dir, protectedSet);
  }
  removeTreePreservingProtectedPaths(rt.stateDir, protectedSet, stateLockBasenames);
}
