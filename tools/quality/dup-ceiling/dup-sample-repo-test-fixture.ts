import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");

export interface ShellRun {
  readonly status: number;
  readonly output: string;
}

type EnvOverrides = Readonly<Record<string, string | undefined>>;

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

async function checkDupLine(repo: string): Promise<string> {
  const { scripts } = parseJson(await readFile(join(repo, "package.json"), "utf8"), PackageSchema);
  const line = scripts["check:dup"];
  if (line === undefined || line.trim().length === 0) {
    throw new Error("package.json 缺 check:dup 脚本");
  }
  return line;
}

export function runShellLine(line: string, cwd: string, env: EnvOverrides = {}): ShellRun {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:VITEST|GITHUB_)/u.test(key)),
  );
  const result = spawnSync("sh", ["-c", line], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...inherited,
      PATH: [join(cwd, "node_modules", ".bin"), process.env["PATH"] ?? ""].join(delimiter),
      NO_COLOR: "1",
      ...env,
    },
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  const output = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  return { status: result.status ?? 1, output };
}

export async function runCheckDup(repo: string): Promise<ShellRun> {
  return runShellLine(await checkDupLine(repo), repo);
}

function keepInMirror(source: string): boolean {
  const name = basename(source);
  return name !== "node_modules" && !/\.test\.tsx?$/u.test(name);
}

export async function buildMirrorRepo(): Promise<{ readonly work: string; readonly repo: string }> {
  const work = await mkdtemp(join(tmpdir(), "orca-dup-entry-"));
  const repo = join(work, "repo");
  await cp(join(REPO_ROOT, "tools"), join(repo, "tools"), { recursive: true, filter: keepInMirror });
  await cp(join(REPO_ROOT, "package.json"), join(repo, "package.json"));
  await symlink(join(REPO_ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  return { work, repo };
}

export function sampleRows(name: string, rows: number, seed: number): string {
  const lines = [`export const ${name} = [`];
  for (let row = 0; row < rows; row += 1) {
    lines.push(
      `  { id: ${String(seed * 1000 + row)}, weight: ${String(seed + row * 7)}, tag: "${name}-${String(row)}" },`,
    );
  }
  lines.push("];", "");
  return lines.join("\n");
}

export async function writeRepoFiles(repo: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relPath, text] of Object.entries(files)) {
    const target = join(repo, relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }
}
