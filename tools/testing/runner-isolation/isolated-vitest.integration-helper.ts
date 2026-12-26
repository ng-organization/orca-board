import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const VITEST_ENTRY = join(REPO, "node_modules", "vitest", "vitest.mjs");
export const PREBUILT_BOARD_DIST_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
export const ISOLATED_DIRS = {
  HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache", XDG_RUNTIME_DIR: "runtime", TMPDIR: "tmp",
} as const;
const UNREACHABLE_MANAGER = "#!/bin/sh\necho 'Failed to connect to bus: No such file or directory' >&2\nexit 1\n";

export interface IsolatedVitestWorkspace {
  readonly root: string;
  readonly started: string;
  readonly reports: string;
  readonly env: Readonly<Record<string, string>>;
  readonly remove: () => Promise<void>;
}

function childConfigSource(root: string): string {
  return [
    'import { isAbsolute, resolve } from "node:path";',
    `import repoConfig from ${JSON.stringify(join(REPO, "vitest.config.ts"))};`,
    `const repo = ${JSON.stringify(REPO)};`,
    `const root = ${JSON.stringify(root)};`,
    'const config = typeof repoConfig === "function" ? await repoConfig({ command: "serve", mode: "test" }) : repoConfig;',
    'const fromRepo = (p) => (typeof p === "string" && !isAbsolute(p) && p.includes("/") ? resolve(repo, p) : p);',
    "const listOf = (v) => (Array.isArray(v) ? v : [v]);",
    "const reporterFromRepo = (r) => (Array.isArray(r) ? [fromRepo(r[0]), ...r.slice(1)] : fromRepo(r));",
    "const withRepoPaths = (t) => (t === undefined ? t : {",
    "  ...t,",
    "  ...(t.setupFiles === undefined ? {} : { setupFiles: listOf(t.setupFiles).map(fromRepo) }),",
    "  ...(t.globalSetup === undefined ? {} : { globalSetup: listOf(t.globalSetup).map(fromRepo) }),",
    "  ...(t.reporters === undefined ? {} : { reporters: listOf(t.reporters).map(reporterFromRepo) }),",
    "});",
    "const projects = (config.test?.projects ?? [])",
    '  .map((p) => (typeof p === "object" && p !== null ? { ...p, test: withRepoPaths(p.test) } : p));',
    'export default { ...config, root, cacheDir: resolve(root, ".vite-cache"),',
    "  test: { ...withRepoPaths(config.test), dir: root, projects, coverage: { enabled: false } } };",
    "",
  ].join("\n");
}

export async function createIsolatedVitestWorkspace(
  prefix: string,
  options?: { readonly withPrebuiltBoardStub?: boolean },
): Promise<IsolatedVitestWorkspace> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const at = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["tools", "started", "reports", "bin", ...Object.values(ISOLATED_DIRS)]) {
    await mkdir(at(dir), { recursive: true, mode: 0o700 });
  }
  for (const tool of ["systemctl", "launchctl", "loginctl"]) await writeFile(at("bin", tool), UNREACHABLE_MANAGER, { mode: 0o755 });
  await writeFile(at("vitest.config.mjs"), childConfigSource(root), "utf8");
  const env: Record<string, string> = Object.fromEntries(Object.entries(ISOLATED_DIRS).map(([key, dir]) => [key, at(dir)]));
  env["PATH"] = `${at("bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
  env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=${at("runtime", "no-such-bus")}`;
  env["NO_COLOR"] = "1";
  if (options?.withPrebuiltBoardStub === true) {
    const prebuiltDir = at("prebuilt-board");
    const indexPath = join(prebuiltDir, "index.html");
    await mkdir(prebuiltDir, { recursive: true, mode: 0o700 });
    await writeFile(indexPath, "<!doctype html><title>probe</title>\n", "utf8");
    await chmod(indexPath, 0o444);
    await chmod(prebuiltDir, 0o555);
    env[PREBUILT_BOARD_DIST_ENV] = prebuiltDir;
  }
  return { root, started: at("started"), reports: at("reports"), env, remove: () => removeReadOnlyTree(root, prefix) };
}

export interface IsolatedVitestRun { readonly code: number | null; readonly output: string }

export function runIsolatedVitest(
  ws: IsolatedVitestWorkspace,
  extraArgs: readonly string[],
  signal: AbortSignal,
): Promise<IsolatedVitestRun> {
  const args = [VITEST_ENTRY, "run", "--config", join(ws.root, "vitest.config.mjs"), "--root", ws.root, ...extraArgs];
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: ws.root, env: ws.env, stdio: ["ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
    let output = "";
    const collect = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", fail);
    child.once("close", (code) => { done({ code, output }); });
  });
}
