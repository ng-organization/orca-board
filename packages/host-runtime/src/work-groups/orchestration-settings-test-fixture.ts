import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
} from "../config/orchestration-config.ts";

export type TomlDoc = Record<string, unknown>;
export type LoadedRole = LoadedOrchestrationConfig["roles"][number];

export interface SettingsDirs {
  /** Random name of the temporary root: it must never show up in anything meant for the web page. */
  readonly rootName: string;
  readonly configDir: string;
  readonly stateDir: string;
  readonly overrideFile: string;
}

const createdRoots: string[] = [];

/** Neither directory exists yet, as on a fresh install. */
export function makeSettingsDirs(overrideText?: string): SettingsDirs {
  const root = mkdtempSync(join(tmpdir(), "orca-settings-"));
  createdRoots.push(root);
  const configDir = join(root, "config");
  const overrideFile = join(configDir, ORCHESTRATION_OVERRIDE_FILE_NAME);
  if (overrideText !== undefined) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(overrideFile, overrideText, "utf8");
  }
  return { rootName: basename(root), configDir, stateDir: join(root, "state"), overrideFile };
}

export function removeSettingsDirs(): void {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** Every file below the two directories with its content, so leftovers of any name are noticed. */
export function snapshotFiles(dirs: SettingsDirs): Readonly<Record<string, string>> {
  const root = dirname(dirs.configDir);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    files.map((entry) => join(entry.parentPath, entry.name)).sort().map((file) => [file.slice(root.length + 1), readFileSync(file, "utf8")]),
  );
}

export function readOverrideDoc(dirs: SettingsDirs): TomlDoc {
  return parseToml(readFileSync(dirs.overrideFile, "utf8"));
}

function isTable(value: unknown): value is TomlDoc {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy of `doc` with exactly one more value at `path`. */
export function withValue(doc: TomlDoc, path: readonly string[], value: unknown): TomlDoc {
  const [head, ...rest] = path;
  if (head === undefined) return doc;
  const child = doc[head];
  return { ...doc, [head]: rest.length === 0 ? value : withValue(isTable(child) ? child : {}, rest, value) };
}

/** What the server gets when it starts with this override file. */
export function loadAsStartup(dirs: SettingsDirs): Promise<LoadedOrchestrationConfig> {
  return loadOrchestrationConfig({ localOverridePath: dirs.overrideFile });
}

export function findRole(config: LoadedOrchestrationConfig, id: string): LoadedRole {
  const role = config.roles.find((entry) => entry.id === id);
  if (role === undefined) throw new Error(`role ${id} not loaded`);
  return role;
}

/** A top-tier model other than `current`: it satisfies every min_model_tier. */
export function otherStrongModel(current: string): string {
  return current === "claude-opus-5-5" ? "gemini-4-carbon-high" : "claude-opus-5-5";
}
