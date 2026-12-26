import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const ADAPTERS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = resolve(ADAPTERS_DIR, "..");
const REPO_ROOT = resolve(SERVER_SRC, "../../..");
const HOST_RUNTIME_SRC = join(REPO_ROOT, "packages/host-runtime/src");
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
  /["'`]orca-board\.sqlite["'`]/u,
  /["'`]server\.lock["'`]/u,
  /["'`]backups["'`]/u,
];

const SERVER_ONLY_FIELDS: readonly string[] = ["quota_command"];

it("criterion 2: apps/server/src/adapters/paths.ts no longer computes directories, file names or ports itself", () => {
  const pathsFile = join(ADAPTERS_DIR, "paths.ts");
  expect(filesMatching(existsSync(pathsFile) ? [pathsFile] : [], OWN_LOCATION_MARKERS)).toEqual([]);
});

it("criterion 2: the backend has no isolated-port calculation of its own", () => {
  expect(filesMatching(sourceFiles(SERVER_SRC), [/orca-home-port/u, /ISOLATED_PORT/u])).toEqual([]);
});

it("criterion 2: the backend has no defaults.toml of its own; the only one in apps/ and packages/ is in packages/host-runtime", () => {
  const found = [...listFiles(join(REPO_ROOT, "apps")), ...listFiles(join(REPO_ROOT, "packages"))]
    .filter((file) => file.endsWith("/defaults.toml"))
    .map((file) => relative(REPO_ROOT, file));
  expect(found).toHaveLength(1);
  expect(found[0]?.startsWith("packages/host-runtime/")).toBe(true);
});

it("criterion 2: the owner credential file format is not defined in the backend", () => {
  expect(filesMatching(sourceFiles(SERVER_SRC), [/token:\s*BearerTokenSchema/u])).toEqual([]);
});

it("criterion 2: the format of the sections both programs read is not defined in the backend", () => {
  const markers = [
    /host:\s*z\.literal\(/u,
    /one_time_code_ttl_seconds:\s*z\./u,
    /reconnect_initial_ms:\s*z\./u,
    /max_diagnostic_file_bytes:\s*z\./u,
    /max_concurrent:\s*z\./u,
    /argv_patterns:\s*z\./u,
  ];
  expect(filesMatching(sourceFiles(SERVER_SRC), markers)).toEqual([]);
});

it("criterion 2: the format of backend-only sections stays in the backend and is not in host-runtime", () => {
  const serverHits = filesMatching(sourceFiles(SERVER_SRC), SERVER_ONLY_FIELDS.map((f) => new RegExp(`${f}:\\s*z\\.`, "u")));
  expect(serverHits.map((hit) => hit.split(" ~ ")[1])).toEqual(expect.arrayContaining(SERVER_ONLY_FIELDS.map((f) => `${f}:\\s*z\\.`)));
  const hostRuntimeFiles = sourceFiles(HOST_RUNTIME_SRC);
  expect(hostRuntimeFiles.length).toBeGreaterThan(0);
  expect(filesMatching(hostRuntimeFiles, SERVER_ONLY_FIELDS.map((f) => new RegExp(`\\b${f}\\b`, "u")))).toEqual([]);
});

it("criterion 2: adapters/config.ts no longer carries its own port priority or port parsing", () => {
  const configFile = join(ADAPTERS_DIR, "config.ts");
  const markers = [/["'`]ORCA_PORT["'`]/u, /\^\\d\+\$/u, /deriveIsolatedPort\(/u];
  expect(filesMatching(existsSync(configFile) ? [configFile] : [], markers)).toEqual([]);
});

it("criterion 2: the backend takes these from @orca-board/host-runtime (workspace dependency)", () => {
  const pkg = parseJson(readFileSync(join(SERVER_SRC, "..", "package.json"), "utf8"), z.object({ dependencies: z.record(z.string(), z.string()) }));
  expect(pkg.dependencies["@orca-board/host-runtime"]).toBe("workspace:*");
});
