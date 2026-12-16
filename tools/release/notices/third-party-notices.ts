import { resolve } from "node:path";
import { build as viteBuild } from "vite";
import {
  extractHeaderSourcesFromFile,
  parseRegisteredPackages,
  parseRegisteredSources,
} from "./notices-markdown.ts";

export const THIRD_PARTY_NOTICES_REPO_PATH =
  "docs/reference/third-party-notices.md";

export const RELEASE_THIRD_PARTY_NOTICES_FILENAME = "THIRD_PARTY_NOTICES.md";

const NODE_MODULES_SEGMENT = "/node_modules/";
const WORKSPACE_SCOPE_PREFIX = "@orca-board/";

function orderByCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stripQueryAndHash(rawPath: string): string {
  const queryIdx = rawPath.indexOf("?");
  const noQuery = queryIdx === -1 ? rawPath : rawPath.slice(0, queryIdx);
  const hashIdx = noQuery.indexOf("#");
  return hashIdx === -1 ? noQuery : noQuery.slice(0, hashIdx);
}

function extractScopedPackageName(remainder: string): string | null {
  const scopeSlash = remainder.indexOf("/");
  if (scopeSlash <= 1) return null;
  const afterScope = remainder.slice(scopeSlash + 1);
  const nextSlash = afterScope.indexOf("/");
  const namePart = nextSlash === -1 ? afterScope : afterScope.slice(0, nextSlash);
  if (namePart.length === 0) return null;
  const scopedName = `${remainder.slice(0, scopeSlash)}/${namePart}`;
  return scopedName.startsWith(WORKSPACE_SCOPE_PREFIX) ? null : scopedName;
}

export function extractBundledPackageNameFromModuleId(
  moduleId: string,
): string | null {
  if (moduleId.length === 0 || moduleId.startsWith("\0")) {
    return null;
  }
  const normalized = stripQueryAndHash(moduleId).replaceAll("\\", "/");
  const prefixed = normalized.startsWith("node_modules/")
    ? `/${normalized}`
    : normalized;
  const lastMarkerIdx = prefixed.lastIndexOf(NODE_MODULES_SEGMENT);
  if (lastMarkerIdx === -1) return null;
  const remainder = prefixed.slice(lastMarkerIdx + NODE_MODULES_SEGMENT.length);
  if (remainder.length === 0 || remainder.startsWith(".")) return null;
  if (remainder.startsWith("@")) {
    return extractScopedPackageName(remainder);
  }
  const slashIdx = remainder.indexOf("/");
  const pkgName = slashIdx === -1 ? remainder : remainder.slice(0, slashIdx);
  return pkgName.length === 0 ? null : pkgName;
}

function collectPackagesFromRollupChunks(
  outputs: readonly (
    | {
        readonly type: "chunk";
        readonly moduleIds: readonly string[];
        readonly modules: Readonly<Record<string, unknown>>;
      }
    | { readonly type: "asset" }
  )[],
  target: Set<string>,
): void {
  for (const item of outputs) {
    if (item.type !== "chunk") continue;
    for (const moduleId of [...item.moduleIds, ...Object.keys(item.modules)]) {
      const pkg = extractBundledPackageNameFromModuleId(moduleId);
      if (pkg !== null) target.add(pkg);
    }
  }
}

export async function collectBundledBoardPackages(
  repoRoot: string,
): Promise<readonly string[]> {
  const savedNodeEnv = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = "production";
  let buildOutput: Awaited<ReturnType<typeof viteBuild>>;
  try {
    buildOutput = await viteBuild({
      root: resolve(repoRoot, "apps/board"),
      mode: "production",
      logLevel: "silent",
      build: { write: false },
    });
  } finally {
    if (savedNodeEnv === undefined) {
      delete process.env["NODE_ENV"];
    } else {
      process.env["NODE_ENV"] = savedNodeEnv;
    }
  }

  const rollupOutputs = Array.isArray(buildOutput)
    ? buildOutput
    : "output" in buildOutput
      ? [buildOutput]
      : [];
  const packages = new Set<string>();
  for (const rollupOutput of rollupOutputs) {
    collectPackagesFromRollupChunks(rollupOutput.output, packages);
  }
  return [...packages].sort(orderByCodeUnits);
}

export function checkBundledBoardPackages(params: {
  readonly noticesMarkdown: string;
  readonly bundledPackages: readonly string[];
}): {
  readonly ok: boolean;
  readonly missingPackages: readonly string[];
} {
  const registered = parseRegisteredPackages(params.noticesMarkdown);
  const missing = new Set<string>();
  for (const pkg of params.bundledPackages) {
    if (!registered.has(pkg)) missing.add(pkg);
  }
  const missingPackages = [...missing].sort(orderByCodeUnits);
  return {
    ok: missingPackages.length === 0,
    missingPackages,
  };
}

function isSourceRegistered(
  registeredSources: ReadonlySet<string>,
  source: string,
): boolean {
  if (registeredSources.has(source)) return true;
  if (/^https?:\/\//iu.test(source)) {
    return registeredSources.has(source.replace(/\/+$/u, ""));
  }
  return false;
}

export function checkBoardSourceHeaders(params: {
  readonly noticesMarkdown: string;
  readonly files: ReadonlyMap<string, string>;
}): {
  readonly ok: boolean;
  readonly unregisteredSources: readonly {
    readonly file: string;
    readonly source: string;
  }[];
} {
  const registeredSources = parseRegisteredSources(params.noticesMarkdown);
  const sortedEntries = [...params.files.entries()].sort((left, right) =>
    orderByCodeUnits(left[0], right[0]),
  );
  const unregisteredSources: {
    readonly file: string;
    readonly source: string;
  }[] = [];

  for (const [filePath, content] of sortedEntries) {
    for (const source of extractHeaderSourcesFromFile(content)) {
      if (!isSourceRegistered(registeredSources, source)) {
        unregisteredSources.push({ file: filePath, source });
      }
    }
  }

  return {
    ok: unregisteredSources.length === 0,
    unregisteredSources,
  };
}
