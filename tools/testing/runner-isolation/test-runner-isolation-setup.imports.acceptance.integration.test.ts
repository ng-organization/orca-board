// https://www.typescriptlang.org/tsconfig/#verbatimModuleSyntax
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const MARKER = "ORCA_ISOLATED_RUN";
const WORK_PREFIX = "orca-257-setup-imports-";
const RECORD_ENV = "ORCA_257_RECORD_OUT";
const RESULT_ENV = "ORCA_257_RESULT_OUT";
const PHASE_KEY = "orca-board.acceptance-257.phase";

function isForbiddenPackage(name: string): boolean {
  return name === "@orca-board/contract" || name === "zod" || name.startsWith("@orpc/");
}


const RECORDER_SOURCE = [
  'import { registerHooks } from "node:module";',
  'import { writeFileSync } from "node:fs";',
  `const PHASE = Symbol.for(${JSON.stringify(PHASE_KEY)});`,
  'globalThis[PHASE] = "start";',
  "const records = [];",
  "registerHooks({",
  "  resolve(specifier, context, nextResolve) {",
  "    const result = nextResolve(specifier, context);",
  '    records.push({ kind: "resolve", phase: globalThis[PHASE], specifier, url: result.url, parent: context.parentURL ?? null });',
  "    return result;",
  "  },",
  "  load(url, context, nextLoad) {",
  '    records.push({ kind: "load", phase: globalThis[PHASE], url });',
  "    return nextLoad(url, context);",
  "  },",
  "});",
  `process.once("exit", () => { writeFileSync(process.env[${JSON.stringify(RECORD_ENV)}], JSON.stringify(records)); });`,
  "",
].join("\n");

function driverSource(): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { isAbsolute, resolve } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    `const REPO = ${JSON.stringify(REPO)};`,
    `const PHASE = Symbol.for(${JSON.stringify(PHASE_KEY)});`,
    'globalThis[PHASE] = "config";',
    'const loaded = (await import(pathToFileURL(resolve(REPO, "vitest.config.ts")).href)).default;',
    'const config = typeof loaded === "function" ? await loaded({ command: "serve", mode: "test" }) : loaded;',
    "const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);",
    "const projects = (config.test?.projects ?? []).filter((p) => typeof p === 'object' && p !== null);",
    "const files = [...list(config.test?.setupFiles), ...projects.flatMap((p) => list(p.test?.setupFiles))]",
    "  .map((p) => (isAbsolute(p) ? p : resolve(REPO, p)));",
    "const setupFiles = [...new Set(files)];",
    `delete process.env[${JSON.stringify(MARKER)}];`,
    'globalThis[PHASE] = "setup";',
    "for (const file of setupFiles) await import(pathToFileURL(file).href);",
    `const marker = process.env[${JSON.stringify(MARKER)}] ?? null;`,
    `writeFileSync(process.env[${JSON.stringify(RESULT_ENV)}], JSON.stringify({ setupFiles, marker }));`,
    "",
  ].join("\n");
}


const RecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("resolve"), phase: z.string(), specifier: z.string(), url: z.string(), parent: z.string().nullable() }),
  z.object({ kind: z.literal("load"), phase: z.string(), url: z.string() }),
]);
type ModuleRecord = z.infer<typeof RecordSchema>;
const ResultSchema = z.object({ setupFiles: z.array(z.string()), marker: z.string().nullable() });

interface ChildRun {
  readonly code: number | null;
  readonly output: string;
  readonly records: readonly ModuleRecord[];
  readonly result: z.infer<typeof ResultSchema> | null;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function runSetupOnlyChild(signal: AbortSignal): Promise<ChildRun> {
  const root = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  cleanups.push(async () => {
    if (isAbsolute(root) && basename(root).startsWith(WORK_PREFIX)) await rm(root, { recursive: true, force: true });
  });
  const d = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/state", "xdg/cache", "run", "tmp"]) {
    await mkdir(d(dir), { recursive: true, mode: 0o700 });
  }
  await writeFile(d("recorder.mjs"), RECORDER_SOURCE, "utf8");
  await writeFile(d("driver.mjs"), driverSource(), "utf8");
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: d("home"),
    XDG_CONFIG_HOME: d("xdg/config"),
    XDG_DATA_HOME: d("xdg/data"),
    XDG_STATE_HOME: d("xdg/state"),
    XDG_CACHE_HOME: d("xdg/cache"),
    XDG_RUNTIME_DIR: d("run"),
    TMPDIR: d("tmp"),
    NO_COLOR: "1",
    [RECORD_ENV]: d("records.json"),
    [RESULT_ENV]: d("result.json"),
  };
  const { code, output } = await new Promise<Pick<ChildRun, "code" | "output">>((done, fail) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(d("recorder.mjs")).href, d("driver.mjs")], {
      cwd: REPO,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      killSignal: "SIGKILL",
    });
    let text = "";
    child.stdout.on("data", (c: Buffer) => { text += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { text += c.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (exitCode) => { done({ code: exitCode, output: text }); });
  });
  const records = existsSync(d("records.json")) ? parseJson(await readFile(d("records.json"), "utf8"), z.array(RecordSchema)) : [];
  const result = existsSync(d("result.json")) ? parseJson(await readFile(d("result.json"), "utf8"), ResultSchema) : null;
  return { code, output, records, result };
}


const PackageJsonSchema = z.looseObject({ name: z.string().optional() });
const packageNameCache = new Map<string, string | null>();

function packageNameOfDir(dir: string): string | null {
  const cached = packageNameCache.get(dir);
  if (cached !== undefined) return cached;
  const pkgFile = join(dir, "package.json");
  let name: string | null = null;
  if (existsSync(pkgFile)) name = parseJson(readFileSync(pkgFile, "utf8"), PackageJsonSchema).name ?? null;
  if (name === null && dirname(dir) !== dir) name = packageNameOfDir(dirname(dir));
  packageNameCache.set(dir, name);
  return name;
}

function packageNameOfUrl(url: string | null): string | null {
  if (url?.startsWith("file:") !== true) return null;
  return packageNameOfDir(dirname(fileURLToPath(url)));
}

function shown(url: string | null): string {
  if (url?.startsWith("file:") !== true) return String(url);
  const path = fileURLToPath(url);
  const rel = relative(REPO, path);
  return rel.startsWith("..") ? path : rel;
}

function forbiddenLoads(records: readonly ModuleRecord[]): { loaded: string[]; enteredFrom: string[] } {
  const loaded = new Set<string>();
  const enteredFrom = new Set<string>();
  for (const record of records) {
    const pkg = packageNameOfUrl(record.url);
    if (pkg === null || !isForbiddenPackage(pkg)) continue;
    if (record.kind === "load") {
      loaded.add(`${pkg}（${record.phase} 阶段）`);
      continue;
    }
    const parentPkg = packageNameOfUrl(record.parent);
    if (parentPkg === null || !isForbiddenPackage(parentPkg)) {
      enteredFrom.add(`${pkg} ← ${shown(record.parent)}（import "${record.specifier}"，${record.phase} 阶段）`);
    }
  }
  return { loaded: [...loaded].sort(), enteredFrom: [...enteredFrom].sort() };
}

it("#257 1 只做 setupFiles 的子进程里，加载过的模块没有 @orca-board/contract、zod、@orpc/*", async ({ signal }) => {
  const run = await runSetupOnlyChild(signal);
  expect({ code: run.code, wroteResult: run.result !== null }, run.output).toEqual({ code: 0, wroteResult: true });
  const setupFiles = run.result?.setupFiles ?? [];
  expect(setupFiles.length, "vitest.config.ts 里没读到 setupFiles").toBeGreaterThan(0);
  const setupPhaseLoads = new Set(run.records.filter((r) => r.kind === "load" && r.phase === "setup").map((r) => r.url));
  expect(setupFiles.filter((file) => !setupPhaseLoads.has(pathToFileURL(file).href)).map((file) => relative(REPO, file))).toEqual([]);
  expect(run.result?.marker ?? "", `setup 跑完 ${MARKER} 应已设上`).not.toBe("");
  expect(forbiddenLoads(run.records)).toEqual({ loaded: [], enteredFrom: [] });
});
