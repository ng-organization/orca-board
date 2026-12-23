import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveAccountConfigDir, resolveDefaultAppDirs, resolveEffectiveHomeDir } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { formatUnknownError, isEnoentError } from "../check-shared.ts";

const CONFIG_FILE_NAME = "script-audit.toml";
const PATH_HINT = "每一项都要是绝对路径，或以 ~/ 开头";

const PathListSchema = z.array(z.string({ error: PATH_HINT }).regex(/^~?\//u, PATH_HINT), {
  error: "要写成路径的列表",
});

const ConfigSchema = z.strictObject({
  directories: PathListSchema,
  exclude: PathListSchema.default([]),
});

export interface ScriptAuditConfig {
  readonly directories: readonly string[];
  readonly exclude: readonly string[];
}

export interface ScriptAuditPaths {
  readonly homeDir: string;
  readonly configFile: string;
  readonly recordFile: string;
  readonly reportFile: string;
}

/** 配置跟着账号走、不跟 ORCA_HOME，规矩同私人词配置；记录和结果放本机状态目录。 */
export function resolveScriptAuditPaths(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
}): ScriptAuditPaths {
  const { stateDir } = resolveDefaultAppDirs(options);
  return {
    homeDir: resolveEffectiveHomeDir(options.env, options.homeDir),
    configFile: join(resolveAccountConfigDir(options), CONFIG_FILE_NAME),
    recordFile: join(stateDir, "script-audit-record.json"),
    reportFile: join(stateDir, "script-audit-report.txt"),
  };
}

function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") return `不认识的项 ${issue.keys.join("、")}`;
  return `${issue.path.map(String).join(".")}：${issue.message}`;
}

function parseConfig(text: string, homeDir: string): ScriptAuditConfig {
  const parsed = ConfigSchema.safeParse(parseToml(text));
  if (!parsed.success) throw new Error(parsed.error.issues.map(describeIssue).join("；"));
  const expand = (path: string): string => resolve(path.startsWith("~/") ? join(homeDir, path.slice(2)) : path);
  return {
    directories: [...new Set(parsed.data.directories.map(expand))],
    exclude: parsed.data.exclude.map(expand),
  };
}

/** 没有配置文件、或目录列表是空的，返回 null；写错了就抛错，说明哪个文件、哪一项。 */
export async function loadScriptAuditConfig(paths: ScriptAuditPaths): Promise<ScriptAuditConfig | null> {
  try {
    const config = parseConfig(await readFile(paths.configFile, "utf8"), paths.homeDir);
    return config.directories.length === 0 ? null : config;
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw new Error(`盘点配置 ${paths.configFile} 有错：${formatUnknownError(err)}`, { cause: err });
  }
}
