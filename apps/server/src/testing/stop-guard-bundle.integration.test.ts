// 打出来的单文件搬到没有 node_modules 的地方照样能判。
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { bundleStopGuard } from "@orca-board/charters";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const COMMANDS = ["pkill -f my-server", "kill 4321", "kill 5101", "echo 'do not pkill'"];
const SCRIPT = `
const { judgeStopCommand } = await import(process.argv[1]);
const readLineage = () => ({ pids: [5101], processGroups: [5101] });
const commands = JSON.parse(process.argv[2]);
console.log(JSON.stringify(commands.map((command) => judgeStopCommand({ command, readLineage }).decision)));
`;

let root: string;
let alone: string;
let bundle: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "orca-stop-guard-"));
  const { file } = await bundleStopGuard({ outDir: join(root, "built") });
  alone = join(root, "alone");
  await mkdir(alone);
  bundle = join(alone, basename(file));
  await copyFile(file, bundle);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

it("只拿走这一个文件，不靠 node_modules 就能判", async () => {
  const args = ["--input-type=module", "-e", SCRIPT, pathToFileURL(bundle).href, JSON.stringify(COMMANDS)];
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: alone, env: {} });
  expect(parseJson(stdout, z.array(z.string()))).toEqual(["deny", "allow", "deny", "allow"]);
  expect(await readdir(alone)).toEqual([basename(bundle)]);
});

it("单文件里不带本机仓库的绝对路径", async () => {
  expect(await readFile(bundle, "utf8")).not.toContain(REPO_ROOT);
});

const PackageSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).default({}),
});

async function readPackages(): Promise<ReadonlyMap<string, z.infer<typeof PackageSchema>>> {
  const dirs = await Promise.all(
    ["apps", "packages"].map(async (top) =>
      (await readdir(join(REPO_ROOT, top))).map((name) => join(REPO_ROOT, top, name)),
    ),
  );
  const list = await Promise.all(
    dirs.flat().map(async (dir) => parseJson(await readFile(join(dir, "package.json"), "utf8"), PackageSchema)),
  );
  return new Map(list.map((pkg) => [pkg.name, pkg]));
}

it("后台和命令工具的生产依赖里没有打包工具（ADR 0025）", async () => {
  const packages = await readPackages();
  const queue = ["@orca-board/server", "@orca-board/cli"];
  const production = new Set<string>();
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    for (const dependency of Object.keys(packages.get(name)?.dependencies ?? {})) {
      if (!production.has(dependency)) queue.push(dependency);
      production.add(dependency);
    }
  }
  expect([...production]).toContain("@orca-board/charters");
  for (const tool of ["vite", "rolldown", "esbuild"]) expect([...production]).not.toContain(tool);
});
