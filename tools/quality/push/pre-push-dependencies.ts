import { mkdir, readFile, readdir, realpath, symlink } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { isEnoentError, runCommandBuffer } from "../check-shared.ts";

/** 依赖目录里各工具自己写的缓存：不接过去，免得检查往原来那份里写东西。 */
const CACHE_DIRS = new Set([".cache", ".vite", ".vite-temp", ".vitest-cache"]);

const PackageNameSchema = z.object({ name: z.string().optional() });

async function ignoreMissing<T>(pending: Promise<T>): Promise<T | null> {
  try {
    return await pending;
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw err;
  }
}

/** 要推的提交里有 package.json 的目录，浅的在前。 */
async function listPackageDirs(checkoutDir: string): Promise<readonly string[]> {
  const listed = await runCommandBuffer("git", ["--no-optional-locks", "ls-files", "-z"], checkoutDir);
  return listed
    .toString("utf8")
    .split("\0")
    .filter((file) => basename(file) === "package.json")
    .map((file) => dirname(file))
    .sort((a, b) => a.split("/").length - b.split("/").length);
}

type PackageNameRead =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "unnamed" }
  | { readonly kind: "unparsable" };

/** 测试样例里故意写坏的 package.json 归到 unparsable：它不是本仓库的包。 */
function readPackageName(raw: string): PackageNameRead {
  try {
    const { name } = parseJson(raw, PackageNameSchema);
    return name === undefined ? { kind: "unnamed" } : { kind: "named", name };
  } catch {
    return { kind: "unparsable" };
  }
}

async function mapLocalPackages(checkoutDir: string, packageDirs: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const byName = new Map<string, string>();
  for (const dir of packageDirs) {
    const read = readPackageName(await readFile(join(checkoutDir, dir, "package.json"), "utf8"));
    if (read.kind === "named" && !byName.has(read.name)) {
      byName.set(read.name, join(checkoutDir, dir));
    }
  }
  return byName;
}

/** 指向同仓库另一个包的链接（落点不在任何依赖目录里）改指临时工作区里的那份，其余照原样链过去。 */
async function resolveLinkTarget(from: string, localPackageDir: string | undefined): Promise<string> {
  if (localPackageDir === undefined) return from;
  const real = await ignoreMissing(realpath(from));
  return real === null || real.split(sep).includes("node_modules") ? from : localPackageDir;
}

async function mirrorModules(
  from: string,
  to: string,
  localPackages: ReadonlyMap<string, string>,
  scope: string,
): Promise<void> {
  const entries = await ignoreMissing(readdir(from, { withFileTypes: true }));
  if (entries === null) return;
  await mkdir(to, { recursive: true });
  for (const entry of entries) {
    if (CACHE_DIRS.has(entry.name)) continue;
    const source = join(from, entry.name);
    const link = join(to, entry.name);
    if (scope === "" && entry.name.startsWith("@")) {
      await mirrorModules(source, link, localPackages, `${entry.name}/`);
      continue;
    }
    const localDir = entry.isSymbolicLink() ? localPackages.get(`${scope}${entry.name}`) : undefined;
    await symlink(await resolveLinkTarget(source, localDir), link);
  }
}

/**
 * 把工作目录装好的依赖接到临时工作区。根目录和各包的 node_modules 都要接；
 * 目录照建、里面逐项链过去，这样同仓库的包读到的是要推的提交，不是工作目录里那份。
 */
export async function linkDependencies(repoRoot: string, checkoutDir: string): Promise<void> {
  const packageDirs = await listPackageDirs(checkoutDir);
  const localPackages = await mapLocalPackages(checkoutDir, packageDirs);
  for (const dir of packageDirs) {
    await mirrorModules(join(repoRoot, dir, "node_modules"), join(checkoutDir, dir, "node_modules"), localPackages, "");
  }
}
