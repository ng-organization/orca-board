import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import * as hostRuntime from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import { z } from "zod";
import { CI_ENV_WRAPPER_PREFIX, findCiEnvConfigViolations } from "../../ci-guards/ci-env/ci-env.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const ENTRY_FILE = "tools/testing/real-verify/real-verify.ts";

const HELPER_NAME = "buildRealVerifyEnv";
type EnvRecord = Readonly<Record<string, string | undefined>>;
type BuildRealVerifyEnv = (orcaHome: string, env: EnvRecord) => EnvRecord;

function isHelper(value: unknown): value is BuildRealVerifyEnv {
  return typeof value === "function";
}

function callWithoutOwnMarker(helper: BuildRealVerifyEnv, orcaHome: string, env: EnvRecord): EnvRecord {
  const marker = hostRuntime.ORCA_ISOLATED_RUN_ENV;
  const saved = process.env[marker];
  Reflect.deleteProperty(process.env, marker);
  try {
    return helper(orcaHome, env);
  } finally {
    if (saved !== undefined) process.env[marker] = saved;
  }
}

it("#215 1 host-runtime 的帮手拼出的真机验证环境：标记是它自己设上的，ORCA_HOME 是这份目录，外面带进来的 ORCA_DATA_DIR/STATE/LOG 不再指到别处，HOME 和 XDG_CONFIG_HOME 保留", () => {
  const helper: unknown = Reflect.get(hostRuntime, HELPER_NAME);
  expect(typeof helper, `@orca-board/host-runtime 没有导出 ${HELPER_NAME}(这份目录, 外面的环境)`).toBe("function");
  if (!isHelper(helper)) return;
  const base = join(tmpdir(), "orca-verify-215-unit");
  const dir = join(base, "cache", "orca-board-verify", "default");
  const outer: EnvRecord = {
    PATH: "/usr/bin:/bin",
    HOME: join(base, "home"),
    XDG_CONFIG_HOME: join(base, "config"),
    ORCA_HOME: join(base, "outer-home"),
    ORCA_DATA_DIR: join(base, "outer-data"),
    ORCA_STATE_DIR: join(base, "outer-state"),
    ORCA_LOG_DIR: join(base, "outer-logs"),
  };
  const result = callWithoutOwnMarker(helper, dir, outer);
  const insideOrUnset = (value: string | undefined): boolean => value === undefined || value === dir || value.startsWith(`${dir}${sep}`);
  expect({
    markerSet: /\S/u.test(result[hostRuntime.ORCA_ISOLATED_RUN_ENV] ?? ""),
    orcaHome: result["ORCA_HOME"],
    dataDir: insideOrUnset(result["ORCA_DATA_DIR"]),
    stateDir: insideOrUnset(result["ORCA_STATE_DIR"]),
    logDir: insideOrUnset(result["ORCA_LOG_DIR"]),
    home: result["HOME"],
    xdgConfigHome: result["XDG_CONFIG_HOME"],
  }, JSON.stringify(result)).toEqual({
    markerSet: true,
    orcaHome: dir,
    dataDir: true,
    stateDir: true,
    logDir: true,
    home: outer["HOME"],
    xdgConfigHome: outer["XDG_CONFIG_HOME"],
  });
});

async function repoScripts(): Promise<Record<string, string>> {
  const text = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  return parseJson(text, z.object({ scripts: z.record(z.string(), z.string()) })).scripts;
}

function ciWorkflowYaml(): Promise<string> {
  return readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
}

it("#215 4 根 package.json 有 verify:real：跑 tools/testing/real-verify.ts，不经 CI 变量的包装器", async () => {
  const script = (await repoScripts())["verify:real"];
  expect(script).toBeDefined();
  expect(script).toContain(ENTRY_FILE);
  expect(script).not.toContain(CI_ENV_WRAPPER_PREFIX.trim());
});

it("#215 4 verify:real 在 NON_WRAPPED_SCRIPTS 里：仓库现在的脚本整体不违规；同样不包装的别的脚本照样算违规", async () => {
  const scripts = await repoScripts();
  const yaml = await ciWorkflowYaml();
  expect(findCiEnvConfigViolations({ packageScripts: scripts, ciWorkflowYaml: yaml })).toEqual([]);

  const unwrappedEntry = { ...scripts, "verify:real": `node ${ENTRY_FILE}` };
  expect(findCiEnvConfigViolations({ packageScripts: unwrappedEntry, ciWorkflowYaml: yaml })).toEqual([]);

  const control = { ...unwrappedEntry, "verify:real-control": `node ${ENTRY_FILE}` };
  const violations = findCiEnvConfigViolations({ packageScripts: control, ciWorkflowYaml: yaml });
  expect(violations.join("\n")).toContain('"verify:real-control"');
  expect(violations.join("\n")).not.toContain('"verify:real"');
});

it("#215 6 AGENTS.md 有一句：真机验证只走 pnpm run verify:real，不在工作目录里直接 orca service install、orca serve，用完跑 --clean", async () => {
  const text = await readFile(join(REPO_ROOT, "AGENTS.md"), "utf8");
  const blocks = text.split(/\n\s*\n|\n(?=\s*[-*] )/u);
  const sentence = blocks.find((block) =>
    ["真机验证", "pnpm run verify:real", "orca service install", "orca serve", "--clean"].every((needle) => block.includes(needle)),
  );
  expect(sentence, "AGENTS.md 里没有同时提到 真机验证、pnpm run verify:real、orca service install、orca serve、--clean 的一句").toBeDefined();
});
