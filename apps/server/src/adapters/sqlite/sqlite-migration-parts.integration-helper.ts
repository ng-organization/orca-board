import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const WORKSPACE_SCOPE = "@orca-board";
const MIGRATIONS_MODULE = "apps/server/src/adapters/sqlite-migrations.ts";
const PARTS_DIR = "apps/server/src/adapters/sqlite/migrations";
const PART_FILE_RE = /^\d{4}-.+\.part\.ts$/u;
const ARCHIVED_PATHS = ["apps/server/package.json", "apps/server/src/adapters", "packages"];
const KEPT_GIT_ENV: ReadonlySet<string> = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"]);

const MigrationSnapshotSchema = z.array(z.object({
  version: z.number().int(),
  name: z.string(),
  sql: z.array(z.string()),
}));
type MigrationSnapshot = z.infer<typeof MigrationSnapshotSchema>;

/** Runs every migration on an in-memory database and prints the SQL each one issued. */
const SNAPSHOT_SCRIPT = `
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
const { SQLITE_MIGRATIONS } = await import(pathToFileURL(process.argv[1]).href);
const real = new DatabaseSync(":memory:");
let sql = [];
const db = new Proxy(real, {
  get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args) => {
      if (key === "exec" || key === "prepare") sql.push(args[0]);
      return value.apply(target, args);
    };
  },
});
const snapshot = SQLITE_MIGRATIONS.map((migration) => {
  sql = [];
  migration.up(db);
  return { version: migration.version, name: migration.name, sql };
});
process.stdout.write(JSON.stringify(snapshot));
`;

async function runNodeScript(script: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", script, ...args],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout;
}

export async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") || KEPT_GIT_ENV.has(key)),
  );
  const { stdout } = await execFileAsync("git", [...args], { cwd, env, encoding: "utf8" });
  return stdout.trim();
}

function linkEntry(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(source, target);
}

/** Gives a copied workspace folder its dependencies: copied siblings first, the repository's own otherwise. */
function linkWorkspaceDependencies(repoRoot: string, copyRoot: string, workspaceDir: string): void {
  const source = join(repoRoot, workspaceDir, "node_modules");
  if (!existsSync(source)) return;
  const target = join(copyRoot, workspaceDir, "node_modules");
  for (const entry of readdirSync(source)) {
    if (entry !== WORKSPACE_SCOPE) linkEntry(join(source, entry), join(target, entry));
  }
  const scope = join(source, WORKSPACE_SCOPE);
  if (!existsSync(scope)) return;
  for (const name of readdirSync(scope)) {
    const copied = join(copyRoot, "packages", name);
    linkEntry(existsSync(copied) ? copied : join(scope, name), join(target, WORKSPACE_SCOPE, name));
  }
}

/** Copies the sources an installed release runs (no tests, no node_modules) in the same relative layout. */
export function stageInstalledSources(repoRoot: string, appRoot: string): void {
  const leftOut = /\.test\.|-test-fixture\.|\.(?:integration|e2e)-helper\./u;
  const sources = ["apps/server/package.json", "apps/server/src/adapters", "apps/cli/package.json", "apps/cli/src", "packages/host-runtime"];
  for (const path of sources) {
    cpSync(join(repoRoot, path), join(appRoot, path), {
      recursive: true,
      filter: (file) => !["node_modules", "testing"].includes(basename(file)) && !leftOut.test(basename(file)),
    });
  }
  for (const dir of ["apps/server", "apps/cli", "packages/host-runtime"]) linkWorkspaceDependencies(repoRoot, appRoot, dir);
}

async function resolveForkPoint(repoRoot: string): Promise<string> {
  try {
    return await runGit(repoRoot, ["merge-base", "HEAD", "origin/main"]);
  } catch (err: unknown) {
    const shallow = await runGit(repoRoot, ["rev-parse", "--is-shallow-repository"]);
    throw new Error(
      `Cannot check merged migrations: git merge-base HEAD origin/main found no fork point (shallow clone: ${shallow}). Fetch the full history of origin/main first.`,
      { cause: err },
    );
  }
}

async function extractCommit(repoRoot: string, commit: string, targetDir: string): Promise<void> {
  const archive = `${targetDir}.tar`;
  await runGit(repoRoot, ["archive", "--format=tar", "-o", archive, commit, "--", ...ARCHIVED_PATHS]);
  mkdirSync(targetDir);
  await execFileAsync("tar", ["-xf", archive, "-C", targetDir]);
  const packages = readdirSync(join(targetDir, "packages")).map((name) => `packages/${name}`);
  for (const dir of ["apps/server", ...packages]) linkWorkspaceDependencies(repoRoot, targetDir, dir);
}

function listPartFiles(root: string): string[] {
  const dir = join(root, PARTS_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((file) => PART_FILE_RE.test(file)) : [];
}

function findChangedPartFiles(forkRoot: string, repoRoot: string): string[] {
  return listPartFiles(forkRoot).flatMap((file) => {
    const version = `v${String(Number(file.slice(0, 4)))}`;
    const current = join(repoRoot, PARTS_DIR, file);
    if (!existsSync(current)) return [`${version} ${file}: removed or renumbered after it was merged`];
    const same = readFileSync(join(forkRoot, PARTS_DIR, file)).equals(readFileSync(current));
    return same ? [] : [`${version} ${file}: content changed after it was merged`];
  });
}

async function snapshotMigrations(root: string): Promise<MigrationSnapshot> {
  return parseJson(await runNodeScript(SNAPSHOT_SCRIPT, [join(root, MIGRATIONS_MODULE)]), MigrationSnapshotSchema);
}

function compareSnapshots(before: MigrationSnapshot, after: MigrationSnapshot): string[] {
  const current = new Map(after.map((migration) => [migration.version, migration]));
  return before.flatMap((merged) => {
    const label = `v${String(merged.version)} ${merged.name}`;
    const now = current.get(merged.version);
    if (now === undefined) return [`${label}: removed or renumbered after it was merged`];
    const same = now.name === merged.name && JSON.stringify(now.sql) === JSON.stringify(merged.sql);
    return same ? [] : [`${label}: content changed after it was merged`];
  });
}

/**
 * Compares the working tree with the commit where the branch left origin/main and lists every migration
 * that was already merged there but is now renumbered, changed or gone. Throws when that commit is unknown.
 */
export async function findChangedMergedMigrations(repoRoot: string): Promise<string[]> {
  const forkPoint = await resolveForkPoint(repoRoot);
  const workDir = mkdtempSync(join(tmpdir(), "orca-merged-migrations-"));
  try {
    const forkRoot = join(workDir, "fork");
    await extractCommit(repoRoot, forkPoint, forkRoot);
    const changedParts = findChangedPartFiles(forkRoot, repoRoot);
    if (changedParts.length > 0) return changedParts;
    const [before, after] = await Promise.all([snapshotMigrations(forkRoot), snapshotMigrations(repoRoot)]);
    return compareSnapshots(before, after);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const AdoptProbeSchema = z.object({ checkId: z.string(), summary: z.string() });
const CopyCheckProbeSchema = z.object({ ok: z.boolean() });
const InstalledProbeSchema = z.object({
  latest: z.number().int().nullable(),
  handWritten: z.number().int().nullable(),
  copyCheck: z.object({ current: CopyCheckProbeSchema, newer: CopyCheckProbeSchema }),
  adopt: z.object({ current: AdoptProbeSchema, newer: AdoptProbeSchema }),
});

/**
 * Asks the staged command-line tool what it makes of two databases: `<work>/current` and `<work>/newer`.
 * The adopt probe gets an adapter that can only read, so it can never reach a real service.
 */
const INSTALLED_PROBE_SCRIPT = `
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [appRoot, workDir] = process.argv.slice(1);
const load = (path) => import(pathToFileURL(join(appRoot, path)).href);
const runtime = await load("packages/host-runtime/src/index.ts");
const { checkSqliteCopyInProcess } = await load("apps/cli/src/release/artifact-verify.ts");
const { executeSetupAdopt } = await load("apps/cli/src/release/setup-adopt.ts");
const { resolveCliConfig } = await load("apps/cli/src/config/config.ts");
const { defaultCliTranslator } = await load("apps/cli/src/shared/messages.ts");
const homeDir = join(workDir, "home");
const env = { HOME: homeDir, ORCA_HOME: join(homeDir, "orca") };
const { config } = await resolveCliConfig({ env, homeDir, translator: defaultCliTranslator });
async function adopt(name) {
  const unit = "[Service]\\nEnvironment=ORCA_DATA_DIR=" + join(workDir, name) + "\\n";
  const adapter = {
    platform: "linux",
    readFileIfExists: async (path) => (path.endsWith(".service") ? unit : null),
  };
  const report = await executeSetupAdopt({ env, homeDir, config, adapter, translator: defaultCliTranslator });
  return { checkId: report.checks[0].id, summary: report.checks[0].summary };
}
const check = (name) => ({ ok: checkSqliteCopyInProcess(join(workDir, name, "orca-board.sqlite")).ok });
process.stdout.write(JSON.stringify({
  latest: runtime.readLatestSqliteSchemaVersion?.() ?? null,
  handWritten: runtime.SUPPORTED_SQLITE_SCHEMA_VERSION ?? null,
  adopt: { current: await adopt("current"), newer: await adopt("newer") },
  copyCheck: { current: check("current"), newer: check("newer") },
}));
`;

export async function probeInstalledCli(
  appRoot: string,
  workDir: string,
): Promise<z.infer<typeof InstalledProbeSchema>> {
  return parseJson(await runNodeScript(INSTALLED_PROBE_SCRIPT, [appRoot, workDir]), InstalledProbeSchema);
}
