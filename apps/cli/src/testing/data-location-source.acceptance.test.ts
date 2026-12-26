import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const CLI_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(CLI_SRC, "../../..");
const NON_SOURCE = /(?:\.test\.tsx?|-test-fixture\.tsx?|\.(?:integration|e2e)-helper\.tsx?)$|(?:^|\/)(?:testing|node_modules|dist)\//u;

function listFiles(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((rel) => !/(?:^|\/)(?:node_modules|dist)(?:\/|$)/u.test(rel)).map((rel) => join(dir, rel))
    : [];
}

function sourceFiles(dir: string): string[] {
  return listFiles(dir).filter((file) => /\.tsx?$/u.test(file) && !NON_SOURCE.test(relative(REPO_ROOT, file)));
}

function filesMatching(files: readonly string[], patterns: readonly RegExp[]): string[] {
  return files
    .flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return patterns.filter((p) => p.test(text)).map((p) => `${relative(REPO_ROOT, file)} ~ ${p.source}`);
    })
    .sort();
}

const OWN_LOCATION_MARKERS: readonly RegExp[] = [
  /["'`]\.config["'`]/u,
  /["'`]\.local["'`]/u,
  /XDG_(?:CONFIG|DATA|STATE)_HOME/u,
  /sha256Hex/u,
  /orca-home-port/u,
  /ISOLATED_PORT/u,
  /47821/u,
  /["'`]config\.toml["'`]/u,
  /["'`]owner-credential\.json["'`]/u,
];

it("criterion 2: apps/cli/src/paths.ts no longer computes directories, file names or ports itself", () => {
  const pathsFile = join(CLI_SRC, "shared/paths.ts");
  expect(filesMatching(existsSync(pathsFile) ? [pathsFile] : [], OWN_LOCATION_MARKERS)).toEqual([]);
});

it("criterion 2: the command tool has no isolated-port calculation of its own", () => {
  expect(filesMatching(sourceFiles(CLI_SRC), [/orca-home-port/u, /ISOLATED_PORT/u])).toEqual([]);
});

it("criterion 2: only one defaults.toml in apps/ and packages/, and it lives in packages/host-runtime", () => {
  const found = [...listFiles(join(REPO_ROOT, "apps")), ...listFiles(join(REPO_ROOT, "packages"))]
    .filter((file) => file.endsWith("/defaults.toml"))
    .map((file) => relative(REPO_ROOT, file));
  expect(found).toHaveLength(1);
  expect(found[0]?.startsWith("packages/host-runtime/")).toBe(true);
});

it("criterion 2: the owner credential file format is not defined in the command tool", () => {
  expect(filesMatching(sourceFiles(CLI_SRC), [/token:\s*BearerTokenSchema/u])).toEqual([]);
});

it("criterion 2: the format of the sections both programs read is not defined in the command tool", () => {
  const markers = [
    /host:\s*z\.literal\(/u,
    /one_time_code_ttl_seconds:\s*z\./u,
    /\b(?:herdr|logging|agents):\s*z\./u,
    /\bmodels:\s*z\./u,
    /server:\s*z\.\w+\(\{\s*port:/u,
  ];
  expect(filesMatching(sourceFiles(CLI_SRC), markers)).toEqual([]);
});

it("criterion 2: config.ts and service-installed.ts no longer carry their own port priority or port parsing", () => {
  const files = ["config/config.ts", "system-service/service-installed.ts"].map((name) => join(CLI_SRC, name)).filter((file) => existsSync(file));
  const markers = [/["'`]ORCA_PORT["'`]/u, /deriveIsolatedPort\(/u, /\[1-9\]\[0-9\]/u, /\^\\d\+\$/u];
  expect(filesMatching(files, markers)).toEqual([]);
});

it("criterion 2: the command tool takes these from @orca-board/host-runtime (workspace dependency)", () => {
  const pkg = parseJson(readFileSync(join(CLI_SRC, "..", "package.json"), "utf8"), z.object({ dependencies: z.record(z.string(), z.string()) }));
  expect(pkg.dependencies["@orca-board/host-runtime"]).toBe("workspace:*");
});

it("D8: the /api prefix is written only in packages/contract, not in the command tool, backend or board", () => {
  const prefixMarkers = [/["'`]\/api["'`]/u, /\}\/api`/u];
  const programs = ["apps/cli/src", "apps/server/src", "apps/board/src"].flatMap((dir) => sourceFiles(join(REPO_ROOT, dir)));
  expect(filesMatching(programs, prefixMarkers)).toEqual([]);
  expect(filesMatching(sourceFiles(join(REPO_ROOT, "packages/contract/src")), [/["'`]\/api["'`]/u])).toHaveLength(1);
});
