import { existsSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sha256Hex } from "@orca-board/contract";
import {
  ORCA_DATA_DIR_ENV,
  ORCA_HOME_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_STATE_HOME_ENV,
  resolveXdgDataHome,
} from "@orca-board/host-runtime";
import { deriveIsolatedPort, readNonEmptyEnv } from "../shared/paths.ts";
import type { PracticeIsolationEnv } from "./types.ts";

const DEFAULT_PRACTICE_DIR_NAME = "orca-board-practice";
export const PRACTICE_SESSION_PREFIX = "orca-p-";
const MAX_UNIX_SOCKET_BYTES = 96;
const ORCA_SHORT_SOCKET_DIR_ENV = "ORCA_SHORT_SOCKET_DIR";
const PRACTICE_MANIFEST_FILE_NAME = "manifest.json";
const PRACTICE_ENV_FILE_NAME = "env.sh";
const PRACTICE_MARKER_FILE_NAME = ".orca-practice-root";

export const PRACTICE_SCRUBBED_ENV_KEYS: readonly string[] = [
  "HC_TERMINAL_ID",
  "HC_SOCKET",
  "ORCA_OWNER_TOKEN",
  "ORCA_TOKEN",
  "ORCA_TOKEN_FILE",
  "ORCA_URL",
  ORCA_PORT_ENV,
  "ORCA_API_PREFIX",
  ORCA_DATA_DIR_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_LOG_DIR_ENV,
];

const EXTRA_SCRUBBED_SUBPROCESS_KEYS: readonly string[] = [
  "TRACEPARENT",
  "TRACESTATE",
  ORCA_HOME_ENV,
];

const ALL_SCRUBBED_HC_KEYS: ReadonlySet<string> = new Set([
  ...PRACTICE_SCRUBBED_ENV_KEYS,
  ...EXTRA_SCRUBBED_SUBPROCESS_KEYS,
]);

export interface SafeRootCheckOptions {
  readonly pathExists?: (candidate: string) => boolean;
  readonly homeDir?: string;
  readonly tempDir?: string;
  readonly cwd?: string;
}

export function resolveDefaultPracticeRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  tempBaseDir: string = tmpdir(),
): string {
  const fromEnv = readNonEmptyEnv(env, "ORCA_PRACTICE_DIR");
  if (fromEnv !== undefined) {
    return resolve(fromEnv);
  }
  return resolve(tempBaseDir, DEFAULT_PRACTICE_DIR_NAME);
}

function derivePracticeSessionName(rootDir: string): string {
  const canonical = resolve(rootDir);
  const digest = sha256Hex(`orca-practice-session:${canonical}`).slice(0, 8);
  return `${PRACTICE_SESSION_PREFIX}${digest}`;
}

function fitsUnixSocketLimit(runtimeDir: string, hcSession: string): boolean {
  const sockPath = join(runtimeDir, "herdr-core", `${hcSession}.sock`);
  return Buffer.byteLength(sockPath, "utf8") <= MAX_UNIX_SOCKET_BYTES;
}

function resolveShortSocketRuntimeDir(
  hcSession: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const shortSocketDir = readNonEmptyEnv(env, ORCA_SHORT_SOCKET_DIR_ENV);
  if (shortSocketDir === undefined || !isAbsolute(shortSocketDir)) return null;
  const candidate = join(resolve(shortSocketDir), hcSession);
  return fitsUnixSocketLimit(candidate, hcSession) ? candidate : null;
}

function resolveIsolatedRuntimeDir(
  canonicalRoot: string,
  hcSession: string,
  tempBaseDir: string = tmpdir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const inRoot = join(canonicalRoot, "rt");
  if (fitsUnixSocketLimit(inRoot, hcSession)) return inRoot;
  const inTmp = join(resolve(tempBaseDir), hcSession);
  if (fitsUnixSocketLimit(inTmp, hcSession)) return inTmp;
  return resolveShortSocketRuntimeDir(hcSession, env) ?? join("/tmp", hcSession);
}

export function buildPracticeIsolationEnv(
  rootDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  tempBaseDir: string = tmpdir(),
): PracticeIsolationEnv {
  const canonicalRoot = resolve(rootDir);
  const orcaHome = join(canonicalRoot, "orca-home");
  const hcXdgBase = join(canonicalRoot, "hc-xdg");
  const aiXdgBase = join(canonicalRoot, "ai-xdg");
  const hcSession = derivePracticeSessionName(canonicalRoot);
  return {
    rootDir: canonicalRoot,
    orcaHome,
    orcaPort: deriveIsolatedPort(orcaHome),
    hcSession,
    hcXdgConfigHome: join(hcXdgBase, "config"),
    hcXdgDataHome: join(hcXdgBase, "data"),
    hcXdgStateHome: join(hcXdgBase, "state"),
    hcXdgRuntimeDir: resolveIsolatedRuntimeDir(canonicalRoot, hcSession, tempBaseDir, env),
    aiXdgConfigHome: join(aiXdgBase, "config"),
    aiXdgDataHome: join(aiXdgBase, "data"),
    aiXdgStateHome: join(aiXdgBase, "state"),
  };
}

function isPathInsideDir(childPath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isSameOrAncestorOf(candidate: string, protectedPath: string): boolean {
  const rel = relative(resolve(candidate), resolve(protectedPath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function findEnclosingGitDir(
  targetPath: string,
  pathExists: (candidate: string) => boolean = existsSync,
): string | null {
  let current = resolve(targetPath);
  for (let depth = 0; depth < 64; depth += 1) {
    if (pathExists(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
  return null;
}

function isEnoentError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function resolveExistingRealPath(target: string): string {
  const trailing: string[] = [];
  let current = resolve(target);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const realBase = realpathSync(current);
      return trailing.length === 0
        ? realBase
        : join(realBase, ...trailing.reverse());
    } catch (err: unknown) {
      if (!isEnoentError(err)) {
        throw err;
      }
      const parent = dirname(current);
      if (parent === current) {
        return resolve(target);
      }
      trailing.push(basename(current));
      current = parent;
    }
  }
  return resolve(target);
}

function assertSinglePathNotProtected(
  candidate: string,
  opts: Required<SafeRootCheckOptions>,
): void {
  if (candidate === dirname(candidate)) {
    throw new Error(
      `Refusing to use filesystem root "${candidate}" as practice directory.`,
    );
  }
  const protectedAncestors: readonly { readonly label: string; readonly path: string }[] = [
    { label: "home directory", path: opts.homeDir },
    { label: "system temp root", path: opts.tempDir },
    { label: "current working directory", path: opts.cwd },
  ];
  for (const item of protectedAncestors) {
    if (isSameOrAncestorOf(candidate, item.path)) {
      throw new Error(
        `Refusing to use "${candidate}" as practice directory: it is the ${item.label} or an ancestor of "${item.path}".`,
      );
    }
  }
  const enclosingRepo = findEnclosingGitDir(candidate, opts.pathExists);
  if (enclosingRepo !== null) {
    throw new Error(
      `Practice directory "${candidate}" is inside git repository "${enclosingRepo}". Generated practice files must never live inside a repository.`,
    );
  }
}

export function assertPracticeRootOutsideRepo(
  rootDir: string,
  pathExistsOrOpts?: ((candidate: string) => boolean) | SafeRootCheckOptions,
): void {
  const optsInput: SafeRootCheckOptions =
    typeof pathExistsOrOpts === "function"
      ? { pathExists: pathExistsOrOpts }
      : (pathExistsOrOpts ?? {});
  const opts: Required<SafeRootCheckOptions> = {
    pathExists: optsInput.pathExists ?? existsSync,
    homeDir: resolveExistingRealPath(optsInput.homeDir ?? homedir()),
    tempDir: resolveExistingRealPath(optsInput.tempDir ?? tmpdir()),
    cwd: resolveExistingRealPath(optsInput.cwd ?? process.cwd()),
  };
  const canonical = resolve(rootDir);
  assertSinglePathNotProtected(canonical, opts);
  const realTarget = resolveExistingRealPath(canonical);
  if (realTarget !== canonical) {
    assertSinglePathNotProtected(realTarget, opts);
  }
}

export async function assertPracticeDirSafeToModify(
  rootDir: string,
  pathExists: (candidate: string) => boolean = existsSync,
): Promise<void> {
  const canonical = resolve(rootDir);
  if (!pathExists(canonical) || pathExists(getMarkerPath(canonical))) return;
  const entries = await readdir(canonical);
  if (entries.length > 0) {
    throw new Error(
      `Refusing to delete or overwrite existing non-empty directory "${canonical}" without practice marker "${PRACTICE_MARKER_FILE_NAME}". Pass a fresh directory or remove unrelated files manually.`,
    );
  }
}

export function resolveOriginalXdgDataHome(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  return resolveXdgDataHome({ env: sourceEnv, homeDir });
}

export function buildIsolatedHcEnv(
  isolation: PracticeIsolationEnv,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && !ALL_SCRUBBED_HC_KEYS.has(key)) {
      result[key] = value;
    }
  }
  result["HC_SESSION"] = isolation.hcSession;
  result[XDG_CONFIG_HOME_ENV] = isolation.hcXdgConfigHome;
  result[XDG_DATA_HOME_ENV] = isolation.hcXdgDataHome;
  result[XDG_STATE_HOME_ENV] = isolation.hcXdgStateHome;
  result["XDG_RUNTIME_DIR"] = isolation.hcXdgRuntimeDir;
  result[ORCA_HOME_ENV] = isolation.orcaHome;
  return result;
}

export function assertIsolatedHcEnv(
  env: Readonly<Record<string, string | undefined>>,
  isolation: PracticeIsolationEnv,
): void {
  if (env["HC_TERMINAL_ID"] !== undefined) {
    throw new Error("Isolation violation: HC_TERMINAL_ID must be stripped before invoking isolated hc.");
  }
  if (env["HC_SOCKET"] !== undefined) {
    throw new Error("Isolation violation: HC_SOCKET must be stripped before invoking isolated hc.");
  }
  const session = env["HC_SESSION"];
  if (session === undefined || !session.startsWith(PRACTICE_SESSION_PREFIX) || session !== isolation.hcSession) {
    throw new Error(`Isolation violation: HC_SESSION must match practice session "${isolation.hcSession}".`);
  }
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  const stateDir = env[XDG_STATE_HOME_ENV];
  const runtimeSafe =
    runtimeDir !== undefined &&
    resolve(runtimeDir) === resolve(isolation.hcXdgRuntimeDir) &&
    (isPathInsideDir(runtimeDir, isolation.rootDir) || resolve(runtimeDir).endsWith(`/${isolation.hcSession}`));
  if (!runtimeSafe || stateDir === undefined || !isPathInsideDir(stateDir, isolation.rootDir)) {
    throw new Error(`Isolation violation: hc XDG runtime/state dirs must match isolated practice paths for "${isolation.rootDir}".`);
  }
}

export function getManifestPath(rootDir: string): string {
  return join(resolve(rootDir), PRACTICE_MANIFEST_FILE_NAME);
}

export function getEnvScriptPath(rootDir: string): string {
  return join(resolve(rootDir), PRACTICE_ENV_FILE_NAME);
}

export function getMarkerPath(rootDir: string): string {
  return join(resolve(rootDir), PRACTICE_MARKER_FILE_NAME);
}
